// The player's state machine. It follows EchoDeck and never edits the queue,
// except to report that a track ended. Everything here runs one step at a
// time, and time comes from now(), so tests need no timers.

import { describe } from './log.js';

export const MAX_FAILURES = 5;
export const FAILURE_PAUSE_MS = 30000;
export const MAX_BACKOFF_MS = 60000;
const REMEMBERED_TRACKS = 100;

/** A track for the log: its title (from the internet, so cleaned) and id. */
export function label(track) {
  const title = String(track?.title ?? '')
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
    .slice(0, 80);
  return `${JSON.stringify(title)} (${track?.id})`;
}

export class Player {
  /**
   * @param {object} deps
   * @param {ReturnType<import('./api.js').createApi>} deps.api
   * @param {object} deps.voice The Discord side; see voice.js.
   * @param {{pollIntervalMs: number, emptyGraceSeconds: number}} deps.config
   * @param {{info: Function, warn: Function, error: Function}} deps.log
   * @param {() => number} [deps.now]
   */
  constructor({ api, voice, config, log, now = Date.now }) {
    Object.assign(this, { api, voice, config, log, now });
    this.state = null; // last full player state from EchoDeck
    this.playback = null; // { token, id, track, attempt, started }
    this.tokens = 0;
    this.finished = []; // ids this player has ended, newest last
    this.pendingAdvance = null; // an ended id EchoDeck hasn't acknowledged yet
    this.idleStartTried = null; // the state version an idle start was last tried at
    this.failures = 0; // tracks in a row that wouldn't play
    this.pausedUntil = 0; // after too many failures
    this.apiFailures = 0;
    this.apiRetryAt = 0;
    this.emptySince = null; // when the channel was last seen without humans
    this.stopped = false;
    this.chain = Promise.resolve();
  }

  /** Poll EchoDeck once and act on the result. */
  tick() {
    return this.#serial(() => this.#tick());
  }

  /** Someone joined or left the voice channel, or the connection changed. */
  voiceChanged() {
    return this.#serial(() => this.#reconcile());
  }

  /** Stop playing and leave, without reporting anything to EchoDeck. */
  shutdown() {
    return this.#serial(async () => {
      this.stopped = true;
      this.#stop();
      await this.voice.leave();
    });
  }

  #serial(step) {
    this.chain = this.chain
      .then(() => (this.stopped ? undefined : step()))
      .catch((err) => this.log.error(`Player step failed: ${describe(err)}`));
    return this.chain;
  }

  async #tick() {
    if (this.now() < this.apiRetryAt) return;
    try {
      if (this.pendingAdvance !== null) {
        await this.#sendAdvance();
      } else {
        const result = await this.api.getState(this.state?.version ?? null);
        if (!result.unchanged) this.state = result;
      }
      this.apiFailures = 0;
    } catch (err) {
      this.#apiFailed(err);
      return;
    }
    await this.#reconcile();
  }

  async #sendAdvance() {
    try {
      this.state = await this.api.advance(this.pendingAdvance);
    } catch (err) {
      if (err.status !== 409) throw err;
      // The room has moved on without us; nothing to report any more.
      this.pendingAdvance = null;
      this.state = await this.api.getState(null);
      return;
    }
    this.pendingAdvance = null;
  }

  #apiFailed(err) {
    this.apiFailures += 1;
    const backoff = Math.min(
      MAX_BACKOFF_MS,
      this.config.pollIntervalMs * 2 ** (this.apiFailures - 1),
    );
    const wait = err?.retryAfterMs ?? backoff;
    this.apiRetryAt = this.now() + wait;
    this.log.warn(
      `EchoDeck request failed (${describe(err)}); retrying in ${Math.ceil(wait / 1000)}s`,
    );
  }

  async #reconcile() {
    const state = this.state;
    if (!state) return;
    const now = this.now();
    if (now < this.pausedUntil) {
      this.#stop();
      return;
    }

    const humans = await this.voice.humanCount();
    const connected = this.voice.isConnected();
    if (humans > 0 || !connected) {
      this.emptySince = null;
    } else {
      this.emptySince ??= now;
      if (now - this.emptySince >= this.config.emptyGraceSeconds * 1000) {
        this.log.info('Voice channel has been empty for the grace period; leaving');
        this.emptySince = null;
        this.#stop();
        await this.voice.leave();
        return;
      }
    }

    const current = state.current;
    if (!current) {
      this.#stop();
      await this.#startIdleRoom(state, humans);
      return;
    }
    // Ended here and reported (or being reported): wait for EchoDeck to move on.
    if (this.finished.includes(current.id)) return;

    if (!connected) {
      if (humans === 0) return; // nobody to play to; join when someone comes
      try {
        await this.voice.join();
      } catch (err) {
        this.log.warn(`Couldn't join the voice channel (${describe(err)}); will retry`);
        return;
      }
    }

    if (this.playback?.id !== current.id) {
      this.#stop();
      this.#start(current, 1);
    }
    if (state.isPaused) this.voice.pause();
    else this.voice.resume();
  }

  /** Nothing is current but songs are waiting: start the room, if anyone is listening. */
  async #startIdleRoom(state, humans) {
    if (state.queueLength === 0 || humans === 0 || this.pendingAdvance !== null) return;
    // Once per version: if the waiting songs are all blocked, the call changes nothing.
    if (this.idleStartTried === state.version) return;
    this.idleStartTried = state.version;
    this.log.info('Room is idle with songs waiting; starting it');
    try {
      this.state = await this.api.advance(null);
    } catch (err) {
      this.#apiFailed(err);
      return;
    }
    await this.#reconcile();
  }

  #start(track, attempt) {
    const token = ++this.tokens;
    this.playback = { token, id: track.id, track, attempt, started: false };
    this.log.info(`Playing ${label(track)}${attempt > 1 ? ' (second try)' : ''}`);
    const ended = (outcome) => this.#serial(() => this.#ended(token, outcome));
    try {
      this.voice.play(track, {
        onStart: () => this.#serial(() => this.#started(token)),
        onEnd: ended,
      });
    } catch (err) {
      this.log.warn(`Couldn't start ${label(track)}: ${describe(err)}`);
      ended({ failed: true });
    }
  }

  #stop() {
    if (!this.playback) return;
    this.playback = null; // first, so the stopped track's end is ignored
    this.voice.stop();
  }

  #started(token) {
    if (this.playback?.token !== token) return;
    this.playback.started = true;
    this.failures = 0;
  }

  async #ended(token, { failed = false } = {}) {
    const playback = this.playback;
    if (playback?.token !== token) return; // stopped on purpose, or already handled
    this.playback = null;
    const { id, track, attempt, started } = playback;

    // Most failures before any sound are a network blip: try the same track once more.
    if (failed && !started && attempt === 1 && this.state?.current?.id === id) {
      this.log.warn(`Couldn't play ${label(track)}; trying again`);
      this.#start(track, 2);
      return;
    }
    if (failed) {
      this.failures += 1;
      this.log.warn(`Couldn't play ${label(track)}; skipping it (${this.failures} in a row)`);
    }

    this.finished.push(id);
    if (this.finished.length > REMEMBERED_TRACKS) this.finished.shift();
    this.pendingAdvance = id;
    try {
      await this.#sendAdvance();
      this.apiFailures = 0;
    } catch (err) {
      this.#apiFailed(err); // tick() retries it
    }

    if (this.failures >= MAX_FAILURES) {
      this.failures = 0;
      this.pausedUntil = this.now() + FAILURE_PAUSE_MS;
      this.log.warn(`${MAX_FAILURES} tracks in a row wouldn't play; waiting 30s`);
      return;
    }
    if (this.pendingAdvance === null) await this.#reconcile();
  }
}
