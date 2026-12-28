import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Player } from '../src/player.js';
import { getStatus } from '../src/status.js';
import { httpError, setup } from './fakes.js';

function make(options) {
  const env = setup(options);
  const player = new Player(env);
  const startedAt = env.clock.t;
  const status = () =>
    getStatus({ player, voice: env.voice, channelName: 'Music', startedAt, now: env.now });
  return { ...env, player, status };
}

describe('getStatus', () => {
  it('describes a playing room, with nothing but plain facts', async () => {
    const { player, voice, clock, api, status } = make({
      room: { current: 'a', queue: ['b', 'c'] },
      humans: 2,
    });
    await player.tick();
    clock.t += 90_500;
    const calls = api.calls.length;
    assert.deepEqual(await status(), {
      room: { title: 'Title a', isPaused: false, shuffle: false, queueLength: 2, upToDate: true },
      voice: { channelName: 'Music', connected: true, humans: 2 },
      uptimeSeconds: 90,
    });
    assert.equal(api.calls.length, calls);

    api.change((room) => Object.assign(room, { isPaused: true, shuffle: true }));
    await player.tick();
    assert.equal((await status()).room.isPaused, true);
    assert.equal((await status()).room.shuffle, true);
    assert.equal(voice.paused, true);
  });

  it('describes an idle room the bot has not joined', async () => {
    const { player, status } = make({ humans: 0 });
    await player.tick();
    assert.deepEqual(await status(), {
      room: { title: null, isPaused: false, shuffle: false, queueLength: 0, upToDate: true },
      voice: { channelName: 'Music', connected: false, humans: 0 },
      uptimeSeconds: 0,
    });
  });

  it('says it is not in the channel after leaving a paused room', async () => {
    const { player, clock, status } = make({ room: { current: 'a', isPaused: true } });
    await player.tick();
    clock.t += 300_000;
    await player.tick();
    const { room, voice } = await status();
    assert.deepEqual(voice, { channelName: 'Music', connected: false, humans: 1 });
    assert.deepEqual([room.title, room.isPaused], ['Title a', true]);
  });

  it('says when EchoDeck is not answering', async () => {
    const { player, api, clock, status } = make({ room: { current: 'a' } });
    api.failures.push(httpError(502));
    await player.tick();
    assert.equal((await status()).room, null);
    clock.t += 2500;
    await player.tick();
    api.failures.push(httpError(502));
    await player.tick();
    assert.deepEqual((await status()).room, {
      title: 'Title a',
      isPaused: false,
      shuffle: false,
      queueLength: 0,
      upToDate: false,
    });
  });
});
