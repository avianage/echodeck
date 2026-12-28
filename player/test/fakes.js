// A fake EchoDeck room with the server's advance rules, and a fake Discord voice side.

import { ApiError } from '../src/api.js';

export function track(id) {
  return {
    id,
    extractedId: `${id}`.padEnd(11, '_'),
    title: `Title ${id}`,
    thumbnail: '',
    type: 'Youtube',
  };
}

export class FakeRoom {
  constructor({ current = null, queue = [], isPaused = false } = {}) {
    this.current = current && track(current);
    this.queue = queue.map(track);
    this.isPaused = isPaused;
    this.shuffle = false;
    this.version = 1;
    this.calls = [];
    this.failures = []; // errors to throw from the next calls, in order
  }

  state() {
    return {
      version: this.version,
      current: this.current,
      isPaused: this.isPaused,
      shuffle: this.shuffle,
      queueLength: this.queue.length,
      next: this.queue
        .slice(0, 5)
        .map(({ id, extractedId, title }) => ({ id, extractedId, title })),
    };
  }

  change(fn) {
    fn(this);
    this.version += 1;
  }

  #maybeFail() {
    if (this.failures.length) throw this.failures.shift();
  }

  async getState(sinceVersion) {
    this.calls.push(['getState', sinceVersion]);
    this.#maybeFail();
    if (sinceVersion === this.version) return { version: this.version, unchanged: true };
    return this.state();
  }

  async advance(finishedStreamId) {
    this.calls.push(['advance', finishedStreamId]);
    this.#maybeFail();
    const from = this.current?.id ?? null;
    if (finishedStreamId === from && (from || this.queue.length)) {
      this.change((room) => {
        room.current = room.queue.shift() ?? null;
        room.isPaused = false;
      });
    }
    return this.state();
  }

  get advances() {
    return this.calls.filter(([name]) => name === 'advance').map(([, id]) => id);
  }
}

export const httpError = (status, retryAfterMs = null) =>
  new ApiError(`HTTP ${status}`, { status, retryAfterMs });

export class FakeVoice {
  constructor({ humans = 1 } = {}) {
    this.humans = humans;
    this.connected = false;
    this.paused = false;
    this.playing = null; // { track, onStart, onEnd }
    this.events = [];
    this.joinFailures = 0;
    this.onChange = () => {};
  }

  isConnected() {
    return this.connected;
  }

  async humanCount() {
    return this.humans;
  }

  async join() {
    if (this.joinFailures > 0) {
      this.joinFailures -= 1;
      throw new Error('join failed');
    }
    this.connected = true;
    this.events.push('join');
  }

  async leave() {
    if (this.connected) this.events.push('leave');
    this.connected = false;
  }

  play(track, handlers) {
    this.playing = { track, ...handlers };
    this.events.push(`play ${track.id}`);
  }

  preload(track) {
    this.events.push(track ? `preload ${track.id}` : 'drop preload');
  }

  stop() {
    if (this.playing) this.events.push(`stop ${this.playing.track.id}`);
    this.playing = null;
  }

  pause() {
    if (!this.paused) this.events.push('pause');
    this.paused = true;
  }

  resume() {
    if (this.paused) this.events.push('resume');
    this.paused = false;
  }

  /** The current track starts making sound. */
  async start(details) {
    await this.playing.onStart(details);
  }

  /** The current track ends; returns the handlers so a test can fire them again. */
  async end(outcome = {}) {
    const playing = this.playing;
    this.playing = null;
    await playing.onEnd(outcome);
    return playing;
  }
}

export function setup({ room = {}, humans = 1, config = {} } = {}) {
  const api = new FakeRoom(room);
  const voice = new FakeVoice({ humans });
  const clock = { t: 1_000_000 };
  const announced = [];
  const timers = [];
  /** Moves the clock on and runs the timers that came due. */
  const pass = async (ms) => {
    clock.t += ms;
    const due = timers.filter((timer) => timer.at <= clock.t);
    for (const timer of due) {
      timers.splice(timers.indexOf(timer), 1);
      await timer.fn();
    }
  };
  const lines = [];
  const log = {
    info: (m) => lines.push(`info ${m}`),
    warn: (m) => lines.push(`warn ${m}`),
    error: (m) => lines.push(`error ${m}`),
  };
  return {
    api,
    voice,
    announced,
    announce: async (text) => announced.push(text),
    clock,
    lines,
    log,
    config: {
      pollIntervalMs: 2500,
      preloadAfterSeconds: 10,
      emptyGraceSeconds: 300,
      idleLeaveSeconds: 300,
      controlKey: 'k',
      ...config,
    },
    now: () => clock.t,
    setTimer: (fn, ms) => timers.push({ at: clock.t + ms, fn }),
    pass,
  };
}
