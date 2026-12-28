import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createQueueExpiry } from '../src/expiry.js';
import { Player } from '../src/player.js';
import { httpError, setup, track } from './fakes.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOTICE = 'The queue was cleared after 72 hours of inactivity.';

/**
 * A room with songs waiting, a paused song and nobody in the channel, with the
 * real player and expiry. Time passes in steps of 10 minutes, polling each time.
 */
async function make(t, options = {}) {
  const { hours = 72, room = { current: 'a', queue: ['b', 'c'], isPaused: true } } = options;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'echo-player-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, 'state');
  const file = path.join(stateDir, 'last-activity.json');
  const env = setup({ room, humans: 0, config: { queueExpireHours: hours, stateDir } });
  options.prepare?.(file);

  const clears = []; // when each clear was asked for
  const failures = [];
  const control = {
    async shuffle(enabled) {
      if (failures.length) throw failures.shift();
      env.api.change((fake) => (fake.shuffle = enabled));
      return enabled;
    },
    async clear() {
      clears.push(env.clock.t);
      if (failures.length) throw failures.shift();
      const removed = env.api.queue.length;
      env.api.change((fake) => (fake.queue = []));
      return removed;
    },
  };
  let player;
  let run;
  function start() {
    player = new Player({ ...env, announce: options.announce ?? env.announce });
    const given = options.control === null ? null : control;
    run = createQueueExpiry({ ...env, player, control: given });
  }
  async function poll() {
    await player.tick();
    await run();
  }
  async function wait(ms) {
    for (let left = ms; left > 0; left -= 10 * MINUTE) {
      env.clock.t += Math.min(left, 10 * MINUTE);
      await poll();
    }
  }
  start();
  await poll();
  const warnings = () => env.lines.filter((line) => line.startsWith('warn'));
  const restart = async () => {
    await player.shutdown();
    start();
    await poll();
  };
  return {
    ...env,
    ...{ clears, failures, file, poll, restart, wait, warnings },
    get player() {
      return player;
    },
  };
}
const saved = (file) => Date.parse(JSON.parse(fs.readFileSync(file, 'utf8')).lastActivity);

describe('queue expiry', () => {
  it('does nothing before the limit, then clears the waiting songs once', async (t) => {
    const env = await make(t);
    await env.wait(71 * HOUR + 50 * MINUTE);
    assert.deepEqual(env.clears, []);
    await env.wait(10 * MINUTE);
    assert.equal(env.clears.length, 1);
    assert.equal(env.api.current.id, 'a'); // the current song stays
    assert.deepEqual(env.announced, [NOTICE]);
    const told = env.lines.filter((line) => line.includes('cleared'));
    assert.deepEqual(told, ['info Queue cleared after 72 hours of inactivity; songs removed: 2']);
    await env.wait(200 * HOUR);
    assert.equal(env.clears.length, 1);
  });

  it('turns shuffle off as well, trying again if that fails', async (t) => {
    const env = await make(t);
    env.api.change((room) => (room.shuffle = true));
    env.failures.push(httpError(500));
    await env.wait(72 * HOUR);
    assert.deepEqual([env.api.shuffle, env.api.queue.length], [true, 2]);
    await env.wait(HOUR);
    assert.deepEqual([env.api.shuffle, env.api.queue.length], [false, 0]);
  });

  it('checks once an hour', async (t) => {
    const env = await make(t, { hours: 1 });
    env.failures.push(...Array.from({ length: 5 }, () => httpError(500)));
    const from = env.clock.t;
    await env.wait(3 * HOUR + 50 * MINUTE);
    assert.deepEqual(
      env.clears.map((at) => at - from),
      [HOUR, 2 * HOUR, 3 * HOUR],
    );
  });

  const change = (fn) => (env) => env.api.change(fn);
  for (const [what, act] of [
    ['a track starting', change((room) => (room.current = track('z')))],
    ['a resume', change((room) => (room.isPaused = false))],
    ['a song being queued', change((room) => room.queue.push(track('d')))],
    ['a command', (env) => env.player.onActivity()],
  ]) {
    it(`starts again after ${what}`, async (t) => {
      const env = await make(t);
      await env.wait(70 * HOUR);
      act(env);
      await env.wait(71 * HOUR);
      assert.deepEqual(env.clears, []);
      await env.wait(2 * HOUR); // it is seen at the next poll, and checked hourly
      assert.equal(env.clears.length, 1);
    });
  }

  it('starts again after joining the channel, and counts from leaving it', async (t) => {
    const env = await make(t);
    await env.wait(70 * HOUR);
    env.api.change((room) => (room.isPaused = false));
    env.voice.humans = 1;
    await env.poll();
    assert.equal(env.voice.connected, true);
    await env.wait(5 * HOUR); // one long song
    env.voice.humans = 0;
    await env.wait(20 * MINUTE);
    assert.equal(env.voice.connected, false);
    await env.wait(71 * HOUR);
    assert.deepEqual(env.clears, []);
    await env.wait(2 * HOUR);
    assert.equal(env.clears.length, 1);
  });

  it('never clears while it is in the channel playing', async (t) => {
    const env = await make(t, { hours: 1, room: { current: 'a', queue: ['b'] } });
    env.voice.humans = 1;
    await env.wait(200 * HOUR);
    assert.equal(env.voice.connected, true);
    assert.deepEqual(env.clears, []);
  });

  it('gives songs added to a long-empty queue the full time', async (t) => {
    const env = await make(t, { room: { current: 'a', isPaused: true } });
    await env.wait(100 * HOUR);
    env.api.change((room) => room.queue.push(track('b')));
    await env.wait(71 * HOUR);
    assert.deepEqual(env.clears, []);
    await env.wait(2 * HOUR);
    assert.equal(env.clears.length, 1);
  });

  it('is off with 0 hours, or without the control key', async (t) => {
    for (const options of [{ hours: 0 }, { control: null }]) {
      const env = await make(t, options);
      await env.wait(200 * HOUR);
      assert.deepEqual(env.clears, []);
      assert.equal(fs.existsSync(env.file), false);
    }
  });

  it('does not act while EchoDeck is down, and checks when it is back', async (t) => {
    const env = await make(t);
    await env.wait(71 * HOUR);
    env.api.failures = Array.from({ length: 12 }, () => httpError(502));
    await env.wait(2 * HOUR);
    assert.deepEqual(env.clears, []);
    await env.wait(10 * MINUTE);
    assert.equal(env.clears.length, 1);
  });

  it('logs a failing clear once, and tries again at the next check', async (t) => {
    const env = await make(t);
    env.failures.push(httpError(500), httpError(500));
    await env.wait(73 * HOUR);
    assert.equal(env.clears.length, 2);
    assert.deepEqual(env.announced, []);
    assert.equal(env.warnings().length, 1);
    assert.match(env.warnings()[0], /Couldn't clear the expired queue \(ApiError: HTTP 500\)/);
    await env.wait(HOUR);
    assert.equal(env.clears.length, 3);
    assert.deepEqual(env.announced, [NOTICE]);
  });

  it('carries on when the message cannot be sent', async (t) => {
    const announce = () => Promise.reject(new Error('Missing Permissions'));
    const env = await make(t, { announce });
    await env.wait(80 * HOUR);
    assert.equal(env.clears.length, 1);
    assert.deepEqual(env.warnings(), ["warn Couldn't announce that: Error: Missing Permissions"]);
  });
});

describe('queue expiry: the saved time', () => {
  it('survives restarts', async (t) => {
    const env = await make(t);
    await env.wait(40 * HOUR);
    await env.restart();
    await env.wait(31 * HOUR);
    await env.restart();
    assert.deepEqual(env.clears, []);
    await env.wait(HOUR);
    assert.equal(env.clears.length, 1);
  });

  it('is checked at startup, after being off', async (t) => {
    const env = await make(t);
    await env.player.shutdown();
    env.clock.t += 73 * HOUR;
    await env.restart();
    assert.equal(env.clears.length, 1);
  });

  it('is updated when it shuts down in the channel', async (t) => {
    const env = await make(t, { room: { current: 'a', queue: ['b'] } });
    env.voice.humans = 1;
    await env.poll();
    env.clock.t += 30 * MINUTE;
    await env.player.shutdown();
    assert.equal(saved(env.file), env.clock.t);
  });

  it('is all the file holds', async (t) => {
    const env = await make(t);
    const text = fs.readFileSync(env.file, 'utf8');
    assert.match(text, /^\{"lastActivity":"[-\d]+T[:.\d]+Z"\}\n$/);
    assert.deepEqual(fs.readdirSync(path.dirname(env.file)), ['last-activity.json']);
  });

  for (const [what, content] of [
    ['damaged', '{"lastAct'],
    ['empty', ''],
    ['null', 'null'],
    ['another shape', '{"lastActivity":{}}'],
    ['in the future', '{"lastActivity":"2999-01-01T00:00:00.000Z"}'],
  ]) {
    it(`counts from now when the file is ${what}`, async (t) => {
      const prepare = (file) => {
        fs.mkdirSync(path.dirname(file));
        fs.writeFileSync(file, content);
      };
      const env = await make(t, { prepare });
      assert.equal(env.warnings().length, 1);
      assert.equal(saved(env.file), env.clock.t);
      await env.wait(71 * HOUR);
      assert.deepEqual(env.clears, []);
      await env.wait(HOUR);
      assert.equal(env.clears.length, 1);
    });
  }

  it('is kept in memory when it cannot be written, with one warning', async (t) => {
    // A file where the folder should be.
    const prepare = (file) => fs.writeFileSync(path.dirname(file), '');
    const env = await make(t, { prepare });
    env.player.onActivity();
    const writes = env.warnings().filter((line) => line.includes("Couldn't save"));
    assert.equal(writes.length, 1);
    await env.wait(72 * HOUR);
    assert.equal(env.clears.length, 1);
  });
});
