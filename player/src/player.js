// The player's state machine. It follows EchoDeck and never edits the queue,
// except to report that a track ended. Everything here runs one step at a
// time, and time comes from now() and setTimer(), so tests need no real timers.

import { describe } from './log.js';

export const MAX_FAILURES = 5;
export const FAILURE_PAUSE_MS = 30000;
export const MAX_BACKOFF_MS = 60000;
export const RETRY_DELAY_MS = 5000;
const REMEMBERED_TRACKS = 100;

/** How often to retry a track that failed before any sound. YouTube's 403s often pass. */
const retriesFor = (reason) => (/^yt-dlp\b.*\b403\b/.test(reason ?? '') ? 2 : 1);

/** What to say when leaving because nothing was playing. */
function idleNotice({ idleLeaveSeconds, controlKey }) {
  const minutes = Math.round(idleLeaveSeconds / 6) / 10; // 90 s is 1.5 minutes
  const unit = minutes === 1 ? 'minute' : 'minutes';
  const hint = controlKey ? ' Use /play to bring me back.' : ''; // no key, no commands
  return `Leaving the voice channel after ${minutes} ${unit} of inactivity.${hint}`;
}

/** A title comes from the internet: no control characters, and at most 80 characters. */
export function cleanTitle(title) {
  const clean = String(title ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ');
  return [...clean].slice(0, 80).join('').trim(); // by character, so an emoji isn't cut in half
}

/** A track for the log: its title and id. */
export function label(track) {
  return `${JSON.stringify(cleanTitle(track?.title))} (${track?.id})`;
}

export class Player {
  /**
   * @param {object} deps
   * @param {ReturnType<import('./api.js').createApi>} deps.api
   * @param {object} deps.voice The Discord side; see voice.js.
   * @param {object} deps.config Uses pollIntervalMs, preloadAfterSeconds, emptyGraceSeconds,
   *   idleLeaveSeconds and controlKey.
   * @param {{info: Function, warn: Function, error: Function}} deps.log
   * @param {(text: string) => Promise<void>} [deps.announce] Tells people in Discord.
   * @param {() => number} [deps.now]
   * @param {(fn: Function, ms: number) => unknown} [deps.setTimer]
   */
  constructor({
    api,
    voice,
    config,
    log,
    announce = async () => {},
    now = Date.now,
    setTimer = setTimeout,
  }) {
    Object.assign(this, { api, voice, config, log, announce, now, setTimer });
    this.state = null; // last full player state from EchoDeck
    this.playback = null; // { token, id, track, attempt, playedAt, started, startedAt }
    this.preloadedId = null; // the next track, once voice.preload() was told to get it ready
    this.endedAt = null; // when the last track ended, until the next one makes sound
    this.tokens = 0;
    this.finished = []; // ids this player has ended, newest last
    this.pendingAdvance = null; // an ended id EchoDeck hasn't acknowledged yet
    this.idleStartTried = null; // the state version an idle start was last tried at
    this.failures = 0; // tracks in a row that wouldn't play
    this.pausedUntil = 0; // after too many failures
    this.apiFailures = 0;
    this.apiRetryAt = 0;
    this.emptySince = null; // when the channel was last seen without humans
    this.idleSince = null; // when it was last connected without playing anything
    this.leftPaused = null; // the paused track it left for being idle; don't rejoin for it
    this.onActivity = () => {}; // see #noticeActivity
    this.seen = { connected: false, room: null }; // as of the last step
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

  /** Someone queued something: start the idle time again, and come back if it had left. */
  activity() {
    return this.#serial(async () => {
      this.idleSince = null;
      this.leftPaused = null;
      await this.#reconcile();
    });
  }

  /** Posts a text in Discord. If that fails, one warning and nothing else. */
  notify(text) {
    // Not awaited: a slow or failing message must not hold up the player.
    Promise.resolve()
      .then(() => this.announce(text))
      .catch((err) => this.log.warn(`Couldn't announce that: ${describe(err)}`));
  }

  /** The room's current track as last seen, or null. */
  get current() {
    return this.state?.current ?? null;
  }

  /**
   * Act on a state EchoDeck returned to a command, without waiting for the next
   * poll. With leaveIfIdle, also leave the channel if the room has nothing left.
   */
  adopt(state, { leaveIfIdle = false } = {}) {
    return this.#serial(async () => {
      // Otherwise a poll got there first, and may have seen even newer changes.
      if (!this.state || state.version > this.state.version) {
        this.state = state;
        await this.#reconcile();
      }
      if (leaveIfIdle && !this.state.current && this.state.queueLength === 0) {
        await this.#leave("Stopped, so I'm leaving the voice channel.");
      }
    });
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
      .catch((err) => this.log.error(`Player step failed: ${describe(err)}`))
      .then(() => this.#checkIdle())
      .then(() => this.#noticeActivity())
      .catch((err) => this.log.error(`Idle check failed: ${describe(err)}`));
    return this.chain;
  }

  /** Stop playing, leave the channel and say why. The room itself isn't changed. */
  async #leave(notice) {
    this.#stop();
    this.#dropPreload();
    this.endedAt = null;
    if (!this.voice.isConnected()) return;
    this.log.info(notice);
    await this.voice.leave();
    this.notify(notice);
  }

  /**
   * Runs after every step. Calls onActivity when it joined or left the channel,
   * or when a track started, resumed or was queued in the room, here or on the web.
   * The first state after a restart isn't news.
   */
  #noticeActivity() {
    const before = this.seen;
    const room = this.state && {
      id: this.state.current?.id ?? null,
      isPaused: this.state.isPaused,
      queueLength: this.state.queueLength,
    };
    this.seen = { connected: this.voice.isConnected(), room };

    const old = before.room;
    const started = old && room.id !== null && room.id !== old.id;
    const resumed = old && room.id !== null && old.isPaused && !room.isPaused;
    const queued = old && room.queueLength > old.queueLength;
    const moved = this.seen.connected !== before.connected;
    if (moved || started || resumed || queued) this.onActivity();
  }

  /** Runs after every step, so also on polls while EchoDeck is down. */
  async #checkIdle() {
    if (this.stopped) return;
    // A track that is loading or waiting for its retry counts as playing.
    const playing = this.playback !== null && !this.state?.isPaused;
    if (playing || !this.voice.isConnected()) {
      this.idleSince = null;
      return;
    }
    this.idleSince ??= this.now();
    if (this.now() - this.idleSince < this.config.idleLeaveSeconds * 1000) return;
    this.idleSince = null;
    this.leftPaused = this.state?.isPaused ? (this.current?.id ?? null) : null;
    await this.#leave(idleNotice(this.config));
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
      this.#dropPreload();
      return;
    }

    const humans = await this.voice.humanCount();
    const connected = this.voice.isConnected();
    if (humans > 0 || !connected) {
      this.emptySince = null;
    } else {
      this.emptySince ??= now;
      if (now - this.emptySince >= this.config.emptyGraceSeconds * 1000) {
        this.emptySince = null;
        await this.#leave("Everyone left the voice channel, so I'm leaving.");
        return;
      }
    }

    const current = state.current;
    if (!current) {
      this.#stop();
      this.#dropPreload();
      this.endedAt = null; // silence from here on isn't a gap between songs
      await this.#startIdleRoom(state, humans);
      return;
    }
    // Ended here and reported (or being reported): wait for EchoDeck to move on.
    if (this.finished.includes(current.id)) return;

    if (!connected) {
      if (humans === 0) return; // nobody to play to; join when someone comes
      if (state.isPaused && this.leftPaused === current.id) return; // still idle
      this.leftPaused = null;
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
    this.#preloadNext(state, now);
  }

  /**
   * Runs on every poll while a track is current. Gets the next one ready once
   * this one has played for a while, and drops it when something else is next.
   */
  #preloadNext(state, now) {
    const next = state.next?.[0] ?? null;
    if (this.preloadedId !== null && this.preloadedId !== next?.id) this.#dropPreload();

    const { preloadAfterSeconds } = this.config;
    // An older EchoDeck doesn't send the video id.
    if (!preloadAfterSeconds || !next?.extractedId || this.preloadedId === next.id) return;
    if (state.isPaused || !this.playback?.started) return;
    if (now - this.playback.startedAt < preloadAfterSeconds * 1000) return;
    this.preloadedId = next.id; // also if it fails: play() then loads it as usual
    this.log.info(`Preloading ${label(next)}`);
    try {
      this.voice.preload(next);
    } catch (err) {
      this.log.warn(`Couldn't preload ${label(next)}: ${describe(err)}`);
    }
  }

  #dropPreload() {
    if (this.preloadedId === null) return;
    this.preloadedId = null;
    this.voice.preload(null);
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
    this.playback = {
      token,
      id: track.id,
      track,
      attempt,
      playedAt: this.now(),
      started: false,
      startedAt: null,
    };
    this.preloadedId = null; // voice.play() uses it or drops it
    this.log.info(`Playing ${label(track)}${attempt > 1 ? ` (try ${attempt})` : ''}`);
    const ended = (outcome) => this.#serial(() => this.#ended(token, outcome));
    try {
      this.voice.play(track, {
        onStart: ({ preloaded = false } = {}) => {
          const at = this.now(); // before waiting for other steps
          return this.#serial(() => this.#started(token, at, preloaded));
        },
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
    this.endedAt = null;
    this.voice.stop();
  }

  #started(token, at, preloaded) {
    if (this.playback?.token !== token) return;
    this.playback.started = true;
    this.playback.startedAt = at;
    this.failures = 0;
    const gap = this.endedAt === null ? '' : `, ${at - this.endedAt} ms after the last track ended`;
    this.endedAt = null;
    const loading = `${at - this.playback.playedAt} ms to load`;
    this.log.info(`First audio: ${loading}${preloaded ? ' (preloaded)' : ''}${gap}`);
  }

  #retry(token) {
    if (this.playback?.token !== token) return; // skipped, stopped or left meanwhile
    this.#start(this.playback.track, this.playback.attempt + 1);
  }

  async #ended(token, { failed = false, reason = null, endedAt = this.now() } = {}) {
    const playback = this.playback;
    if (playback?.token !== token) return; // stopped on purpose, or already handled
    const { id, track, attempt, started } = playback;
    this.endedAt ??= endedAt; // a track that never made sound is part of the gap

    // Most failures before any sound are a network blip: wait, then try the same track again.
    if (failed && !started && attempt <= retriesFor(reason) && this.state?.current?.id === id) {
      this.log.warn(
        `Couldn't play ${label(track)}; trying again in ${Math.ceil(RETRY_DELAY_MS / 1000)}s`,
      );
      // It stays this.playback while it waits, so polls don't restart it. The new
      // token drops late events; a skip or stop clears it, which cancels the retry.
      const waiting = ++this.tokens;
      this.playback = { ...playback, token: waiting };
      this.setTimer(() => this.#serial(() => this.#retry(waiting)), RETRY_DELAY_MS);
      return;
    }
    this.playback = null;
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
