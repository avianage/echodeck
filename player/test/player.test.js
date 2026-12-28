import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FAILURE_PAUSE_MS, MAX_BACKOFF_MS, Player, RETRY_DELAY_MS } from '../src/player.js';
import { httpError, setup, track } from './fakes.js';

/** Waits until steps queued by other steps have run too. */
async function settled(player) {
  let chain;
  do {
    chain = player.chain;
    await chain;
  } while (chain !== player.chain);
}

function make(options) {
  const env = setup(options);
  const player = new Player(env);
  return { ...env, player };
}

describe('start', () => {
  it('joins and plays the current track', async () => {
    const { player, api, voice } = make({ room: { current: 'a', queue: ['b'] } });
    await player.tick();
    assert.deepEqual(voice.events, ['join', 'play a']);
    assert.deepEqual(api.calls, [['getState', null]]);
    assert.deepEqual(api.advances, []);
  });

  it('polls with sinceVersion and changes nothing while unchanged', async () => {
    const { player, api, voice } = make({ room: { current: 'a' } });
    await player.tick();
    await player.tick();
    await player.tick();
    assert.deepEqual(api.calls.slice(1), [
      ['getState', 1],
      ['getState', 1],
    ]);
    assert.deepEqual(voice.events, ['join', 'play a']);
  });

  it('waits for a listener before joining', async () => {
    const { player, voice } = make({ room: { current: 'a' }, humans: 0 });
    await player.tick();
    assert.deepEqual(voice.events, []);
    voice.humans = 1;
    await player.voiceChanged();
    assert.deepEqual(voice.events, ['join', 'play a']);
  });

  it('retries a failed join on the next poll', async () => {
    const { player, voice, lines } = make({ room: { current: 'a' } });
    voice.joinFailures = 1;
    await player.tick();
    assert.deepEqual(voice.events, []);
    assert.match(lines.at(-1), /Couldn't join/);
    await player.tick();
    assert.deepEqual(voice.events, ['join', 'play a']);
  });
});

describe('pause and resume', () => {
  it('follows isPaused, without restarting the track', async () => {
    const { player, api, voice } = make({ room: { current: 'a' } });
    await player.tick();
    api.change((room) => (room.isPaused = true));
    await player.tick();
    api.change((room) => (room.isPaused = false));
    await player.tick();
    assert.deepEqual(voice.events, ['join', 'play a', 'pause', 'resume']);
  });

  it('starts a paused track paused', async () => {
    const { player, voice } = make({ room: { current: 'a', isPaused: true } });
    await player.tick();
    assert.deepEqual(voice.events, ['join', 'play a', 'pause']);
  });
});

describe('a state returned to a command', () => {
  it('is acted on at once, without a poll', async () => {
    const { player, api, voice } = make({ room: { current: 'a', queue: ['b'] } });
    await player.tick();
    assert.equal(player.current.id, 'a');
    const polls = api.calls.length;
    api.change((room) => (room.current = room.queue.shift()));
    await player.adopt(api.state());
    assert.equal(player.current.id, 'b');
    assert.deepEqual(voice.events, ['join', 'play a', 'stop a', 'play b']);
    assert.equal(api.calls.length, polls);
  });

  it('is ignored when a poll has already seen something newer', async () => {
    const { player, api, voice } = make({ room: { current: 'a', queue: ['b'] } });
    const old = api.state();
    api.change((room) => (room.current = room.queue.shift()));
    await player.tick();
    await player.adopt(old);
    assert.deepEqual(voice.events, ['join', 'play b']);
  });
});

describe('/stop', () => {
  /** What POST /stop does to the room. */
  const stopRoom = (api) =>
    api.change((room) => Object.assign(room, { current: null, queue: [], isPaused: false }));
  const LEAVE = { leaveIfIdle: true };

  it('stops and leaves at once, with people still in the channel', async () => {
    const { player, api, voice } = make({ room: { current: 'a', queue: ['b'] } });
    await player.tick();
    await voice.start();
    const calls = api.calls.length;
    stopRoom(api);
    await player.adopt(api.state(), LEAVE);
    assert.deepEqual(voice.events, ['join', 'play a', 'stop a', 'leave']);
    assert.equal(api.calls.length, calls); // no poll, and the track isn't reported

    await player.tick();
    assert.equal(voice.connected, false); // it doesn't come back for an idle room
  });

  it('leaves even when a poll saw the stop first', async () => {
    const { player, api, voice } = make({ room: { current: 'a' } });
    await player.tick();
    stopRoom(api);
    await player.tick();
    assert.equal(voice.connected, true);
    await player.adopt(api.state(), LEAVE);
    assert.deepEqual(voice.events, ['join', 'play a', 'stop a', 'leave']);
  });

  it('stays when a song was added right after', async () => {
    const { player, api, voice } = make({ room: { current: 'a' } });
    await player.tick();
    stopRoom(api);
    const stopped = api.state();
    api.change((room) => room.queue.push(track('b')));
    await player.tick(); // sees the new song before the stop's answer arrives
    await player.adopt(stopped, LEAVE);
    assert.deepEqual(voice.events, ['join', 'play a', 'stop a', 'play b']);
  });

  it('cancels a retry that is waiting', async () => {
    const { player, api, voice, pass } = make({ room: { current: 'a' } });
    await player.tick();
    await voice.end({ failed: true });
    stopRoom(api);
    await player.adopt(api.state(), LEAVE);
    await pass(RETRY_DELAY_MS);
    assert.deepEqual(voice.events, ['join', 'play a', 'leave']);
    assert.deepEqual(api.advances, []);
  });

  it('comes back when something is queued again', async () => {
    const { player, api, voice } = make({ room: { current: 'a' } });
    await player.tick();
    stopRoom(api);
    await player.adopt(api.state(), LEAVE);
    api.change((room) => room.queue.push(track('b')));
    await player.tick();
    assert.deepEqual(voice.events.slice(-2), ['join', 'play b']);
  });

  it('is the only thing that leaves early: a queue that runs out does not', async () => {
    const { player, api, voice } = make({ room: { current: 'a' } });
    await player.tick();
    await voice.end();
    assert.equal(api.current, null);
    assert.equal(voice.connected, true);
  });
});

describe('changes made elsewhere', () => {
  it('switches track when the room is skipped, without reporting anything', async () => {
    const { player, api, voice } = make({ room: { current: 'a', queue: ['b'] } });
    await player.tick();
    api.change((room) => (room.current = room.queue.shift()));
    await player.tick();
    assert.deepEqual(voice.events, ['join', 'play a', 'stop a', 'play b']);
    assert.deepEqual(api.advances, []);
  });

  it('stops when the room has nothing current', async () => {
    const { player, api, voice } = make({ room: { current: 'a' } });
    await player.tick();
    api.change((room) => (room.current = null));
    await player.tick();
    assert.deepEqual(voice.events, ['join', 'play a', 'stop a']);
    assert.equal(voice.connected, true);
    assert.deepEqual(api.advances, []);
  });

  it('ignores the end of a track it stopped', async () => {
    const { player, api, voice } = make({ room: { current: 'a', queue: ['b'] } });
    await player.tick();
    const old = voice.playing;
    api.change((room) => (room.current = room.queue.shift()));
    await player.tick();
    await old.onEnd({});
    assert.deepEqual(api.advances, []);
    assert.equal(voice.playing.track.id, 'b');
  });
});

describe('idle room', () => {
  it('starts it only when someone is listening', async () => {
    const { player, api, voice } = make({ room: { queue: ['a', 'b'] }, humans: 0 });
    await player.tick();
    await player.tick();
    assert.deepEqual(api.advances, []);
    assert.deepEqual(voice.events, []);

    voice.humans = 1;
    await player.voiceChanged();
    assert.deepEqual(api.advances, [null]);
    assert.deepEqual(voice.events, ['join', 'play a']);
  });

  it('does nothing with an empty queue', async () => {
    const { player, api, voice } = make();
    await player.tick();
    assert.deepEqual(api.advances, []);
    assert.deepEqual(voice.events, []);
  });

  it('tries once per state version when starting changes nothing', async () => {
    const { player, api } = make({ room: { queue: ['a'] } });
    api.advance = async (id) => {
      api.calls.push(['advance', id]);
      return api.state(); // every waiting song is blocked
    };
    await player.tick();
    await player.tick();
    await player.tick();
    assert.deepEqual(api.advances, [null]);
    api.change((room) => room.queue.push({ ...room.queue[0], id: 'b' }));
    await player.tick();
    assert.deepEqual(api.advances, [null, null]);
  });
});

describe('track end', () => {
  it('reports the finished track once and plays the next', async () => {
    const { player, api, voice } = make({ room: { current: 'a', queue: ['b'] } });
    await player.tick();
    await voice.start();
    const ended = await voice.end();
    await ended.onEnd({}); // a duplicate end event
    await player.tick();
    assert.deepEqual(api.advances, ['a']);
    assert.deepEqual(voice.events, ['join', 'play a', 'play b']);
  });

  it('stops at the end of the queue', async () => {
    const { player, api, voice } = make({ room: { current: 'a' } });
    await player.tick();
    await voice.end();
    await player.tick();
    assert.deepEqual(api.advances, ['a']);
    assert.equal(api.current, null);
    assert.equal(voice.playing, null);
  });

  it('accepts that the room already moved on', async () => {
    const { player, api, voice } = make({ room: { current: 'a', queue: ['b', 'c'] } });
    await player.tick();
    api.change((room) => (room.current = room.queue.shift())); // skipped meanwhile
    await voice.end();
    assert.deepEqual(api.advances, ['a']);
    assert.equal(api.current.id, 'b'); // not advanced twice
    assert.equal(voice.playing.track.id, 'b');
  });

  it('refreshes the state after a 409', async () => {
    const { player, api, voice } = make({ room: { current: 'a', queue: ['b'] } });
    await player.tick();
    api.failures.push(httpError(409));
    api.change((room) => (room.current = room.queue.shift()));
    await voice.end();
    assert.deepEqual(api.calls.slice(-2), [
      ['advance', 'a'],
      ['getState', null],
    ]);
    assert.equal(voice.playing.track.id, 'b');
  });

  it('retries a failed report without replaying the track or reporting it twice', async () => {
    const { player, api, voice, clock } = make({ room: { current: 'a', queue: ['b'] } });
    await player.tick();
    api.failures.push(httpError(502), httpError(503));
    await voice.end();
    assert.equal(voice.playing, null);

    clock.t += 2500;
    await player.tick(); // second failure
    assert.equal(voice.playing, null);
    clock.t += 2000;
    await player.tick(); // still backing off: 5 s after two failures
    assert.deepEqual(api.advances, ['a', 'a']);
    clock.t += 3000;
    await player.tick();
    assert.deepEqual(api.advances, ['a', 'a', 'a']);
    assert.equal(api.current.id, 'b');
    assert.deepEqual(voice.events, ['join', 'play a', 'play b']);
  });
});

const FORBIDDEN = {
  failed: true,
  reason: 'yt-dlp exited with 1: ERROR: unable to download video data: HTTP Error 403: Forbidden',
};

describe('tracks that will not play', () => {
  /** Fails the current track's first try and its retry. */
  async function failTwice({ voice, pass }) {
    await voice.end({ failed: true });
    await pass(RETRY_DELAY_MS);
    await voice.end({ failed: true });
  }

  it('retries a track once after 5 s, then skips it', async () => {
    const { player, api, voice, pass } = make({ room: { current: 'a', queue: ['b'] } });
    await player.tick();
    await voice.end({ failed: true });
    await pass(4999);
    await player.tick(); // a poll while waiting doesn't restart it
    assert.deepEqual(voice.events, ['join', 'play a']);
    await pass(1);
    assert.deepEqual(voice.events, ['join', 'play a', 'play a']);
    assert.deepEqual(api.advances, []);
    await voice.end({ failed: true });
    assert.deepEqual(api.advances, ['a']);
    assert.equal(voice.playing.track.id, 'b');
  });

  it('retries twice, 5 s apart, when yt-dlp got a 403', async () => {
    const { player, api, voice, pass } = make({ room: { current: 'a', queue: ['b'] } });
    await player.tick();
    for (let retry = 1; retry <= 2; retry += 1) {
      await voice.end(FORBIDDEN);
      await pass(RETRY_DELAY_MS - 1);
      assert.equal(voice.playing, null);
      await pass(1);
      assert.equal(voice.playing.track.id, 'a');
    }
    assert.deepEqual(api.advances, []);
    await voice.end(FORBIDDEN);
    assert.deepEqual(api.advances, ['a']);
    assert.equal(player.failures, 1); // one track, however many tries
    assert.deepEqual(voice.events, ['join', 'play a', 'play a', 'play a', 'play b']);
  });

  it('gives the second retry only for a 403 from yt-dlp', async () => {
    const reasons = [
      'yt-dlp exited with 1: ERROR: Video unavailable',
      'yt-dlp exited with 1: ERROR: [youtube] ab403cdefgh: Video unavailable',
      'ffmpeg exited with 1: 403',
      'no audio after 30s',
    ];
    for (const reason of reasons) {
      const { player, api, voice, pass } = make({ room: { current: 'a', queue: ['b'] } });
      await player.tick();
      await voice.end({ failed: true, reason });
      await pass(RETRY_DELAY_MS);
      await voice.end({ failed: true, reason });
      assert.deepEqual(api.advances, ['a'], reason);
    }
  });

  it('drops the retry when the track is skipped while it waits', async () => {
    const { player, api, voice, pass } = make({ room: { current: 'a', queue: ['b'] } });
    await player.tick();
    await voice.end({ failed: true });
    api.change((room) => (room.current = room.queue.shift()));
    await player.tick();
    await pass(RETRY_DELAY_MS);
    assert.deepEqual(voice.events, ['join', 'play a', 'play b']);
    assert.deepEqual(api.advances, []);
  });

  it('drops the retry on shutdown', async () => {
    const { player, voice, pass } = make({ room: { current: 'a' } });
    await player.tick();
    await voice.end({ failed: true });
    await player.shutdown();
    await pass(RETRY_DELAY_MS);
    assert.deepEqual(voice.events, ['join', 'play a', 'leave']);
  });

  it('ignores a duplicate failure while it waits', async () => {
    const { player, api, voice, pass } = make({ room: { current: 'a', queue: ['b'] } });
    await player.tick();
    const ended = await voice.end({ failed: true });
    await ended.onEnd({ failed: true });
    await pass(RETRY_DELAY_MS);
    assert.deepEqual(voice.events, ['join', 'play a', 'play a']);
    assert.deepEqual(api.advances, []);
  });

  it('does not restart a track that failed after it started', async () => {
    const { player, api, voice } = make({ room: { current: 'a', queue: ['b'] } });
    await player.tick();
    await voice.start();
    await voice.end({ failed: true });
    assert.deepEqual(api.advances, ['a']);
  });

  it('waits 30 s after 5 in a row, then carries on', async () => {
    const queue = ['b', 'c', 'd', 'e', 'f', 'g'];
    const { player, api, voice, clock, lines, pass } = make({ room: { current: 'a', queue } });
    await player.tick();
    for (let i = 0; i < 5; i += 1) await failTwice({ voice, pass });
    assert.deepEqual(api.advances, ['a', 'b', 'c', 'd', 'e']);
    assert.equal(voice.playing, null);
    assert.match(lines.at(-1), /5 tracks in a row/);

    clock.t += FAILURE_PAUSE_MS - 1;
    await player.tick();
    assert.equal(voice.playing, null);
    clock.t += 1;
    await player.tick();
    assert.equal(voice.playing.track.id, 'f');
  });

  it('counts only failures in a row', async () => {
    const queue = 'bcdefgh'.split('');
    const { player, api, voice, pass } = make({ room: { current: 'a', queue } });
    await player.tick();
    for (let i = 0; i < 4; i += 1) await failTwice({ voice, pass });
    await voice.start(); // e plays
    await voice.end();
    await failTwice({ voice, pass });
    assert.deepEqual(api.advances, ['a', 'b', 'c', 'd', 'e', 'f']);
    assert.equal(voice.playing.track.id, 'g');
  });

  it('treats a play() that throws as a failure', async () => {
    const { player, api, voice, pass } = make({ room: { current: 'a', queue: ['b'] } });
    voice.play = () => {
      throw new Error('bad id');
    };
    await player.tick();
    await settled(player);
    for (let i = 0; i < 2; i += 1) {
      await pass(RETRY_DELAY_MS);
      await settled(player);
    }
    // Each track gets two tries; then the room is empty.
    assert.deepEqual(api.advances, ['a', 'b']);
    assert.equal(api.current, null);
  });
});

describe('empty channel', () => {
  it('leaves after the grace period and comes back for a listener', async () => {
    const { player, api, voice, clock } = make({ room: { current: 'a', queue: ['b'] } });
    await player.tick();
    voice.humans = 0;
    await player.voiceChanged();
    clock.t += 299_999;
    await player.tick();
    assert.equal(voice.connected, true);
    assert.equal(voice.playing.track.id, 'a'); // keeps playing during the grace period

    clock.t += 1;
    await player.tick();
    assert.deepEqual(voice.events.slice(-2), ['stop a', 'leave']);
    await player.tick();
    assert.equal(voice.connected, false);

    voice.humans = 1;
    await player.voiceChanged();
    assert.deepEqual(voice.events.slice(-2), ['join', 'play a']);
    assert.deepEqual(api.advances, []);
  });

  it('restarts the grace period when someone comes back', async () => {
    const { player, voice, clock } = make({ room: { current: 'a' } });
    await player.tick();
    voice.humans = 0;
    await player.voiceChanged();
    clock.t += 200_000;
    voice.humans = 1;
    await player.voiceChanged();
    voice.humans = 0;
    await player.voiceChanged();
    clock.t += 200_000;
    await player.tick();
    assert.equal(voice.connected, true);
  });
});

describe('idle', () => {
  const NOTICE =
    'Leaving the voice channel after 5 minutes of inactivity. Use /play to bring me back.';
  const IDLE_MS = 300_000;

  /** Joins, plays `a` to its end and is left with an empty queue. */
  async function idleRoom(options = {}) {
    const env = make({ room: { current: 'a' }, ...options });
    await env.player.tick();
    await env.voice.start();
    await env.voice.end();
    return env;
  }
  /** Lets time pass, polling as often as the real loop does. */
  async function wait({ player, clock }, ms) {
    for (let left = ms; left > 0; left -= 2500) {
      clock.t += Math.min(2500, left);
      await player.tick();
    }
  }

  it('leaves with people still there, and says so once', async () => {
    const env = await idleRoom();
    await wait(env, IDLE_MS - 1);
    assert.equal(env.voice.connected, true);
    assert.deepEqual(env.announced, []);
    await wait(env, 1);
    assert.equal(env.voice.connected, false);
    assert.deepEqual(env.announced, [NOTICE]);

    await wait(env, IDLE_MS * 2);
    await env.player.voiceChanged();
    assert.deepEqual(env.voice.events, ['join', 'play a', 'leave']);
    assert.deepEqual(env.announced, [NOTICE]);
  });

  it('counts paused as idle, and does not come back while still paused', async () => {
    const env = make({ room: { current: 'a', queue: ['b'] } });
    await env.player.tick();
    await env.voice.start();
    env.api.change((room) => (room.isPaused = true));
    await env.player.tick();
    await wait(env, IDLE_MS);
    assert.deepEqual(env.announced, [NOTICE]);
    assert.deepEqual(env.voice.events.slice(-2), ['stop a', 'leave']);
    assert.deepEqual(env.api.advances, []); // the room keeps its place

    await wait(env, 60_000);
    await env.player.voiceChanged();
    assert.equal(env.voice.connected, false);

    env.api.change((room) => (room.isPaused = false)); // resumed, here or on the web
    await env.player.tick();
    assert.deepEqual(env.voice.events.slice(-3), ['join', 'play a', 'resume']);
  });

  it('comes back for /play after leaving a paused room', async () => {
    const env = make({ room: { current: 'a', isPaused: true } });
    await env.player.tick();
    await wait(env, IDLE_MS);
    assert.equal(env.voice.connected, false);
    env.api.change((room) => room.queue.push(track('b')));
    await env.player.activity();
    assert.equal(env.voice.connected, true);
    assert.equal(env.voice.paused, true);
    await wait(env, IDLE_MS); // and leaves again if nobody resumes
    assert.deepEqual(env.announced, [NOTICE, NOTICE]);
  });

  it('comes back when a song is queued after the queue ran out', async () => {
    const env = await idleRoom();
    await wait(env, IDLE_MS);
    env.api.change((room) => room.queue.push(track('b')));
    await env.player.tick();
    assert.deepEqual(env.voice.events.slice(-2), ['join', 'play b']);
  });

  it('starts the time again for a track, even a short one between polls', async () => {
    const env = await idleRoom();
    await wait(env, IDLE_MS - 2500);
    env.api.change((room) => room.queue.push(track('b')));
    await env.player.tick();
    await env.voice.start();
    await env.voice.end();
    await wait(env, IDLE_MS - 1);
    assert.deepEqual(env.announced, []);
    await wait(env, 1);
    assert.deepEqual(env.announced, [NOTICE]);
  });

  it('starts the time again for a resume, however brief', async () => {
    const env = make({ room: { current: 'a', isPaused: true } });
    await env.player.tick();
    await wait(env, IDLE_MS - 2500);
    for (const isPaused of [false, true]) {
      env.api.change((room) => (room.isPaused = isPaused));
      await env.player.adopt(env.api.state());
    }
    await wait(env, IDLE_MS - 1);
    assert.deepEqual(env.announced, []);
    await wait(env, 1);
    assert.deepEqual(env.announced, [NOTICE]);
  });

  it('starts the time again for /play', async () => {
    const env = await idleRoom();
    await wait(env, IDLE_MS - 2500);
    await env.player.activity();
    await wait(env, IDLE_MS - 1);
    assert.deepEqual(env.announced, []);
    await wait(env, 1);
    assert.deepEqual(env.announced, [NOTICE]);
  });

  it('never leaves during a song, however long', async () => {
    const env = make({ room: { current: 'a' } });
    await env.player.tick();
    await env.voice.start();
    await wait(env, IDLE_MS * 10);
    assert.equal(env.voice.connected, true);
    assert.deepEqual(env.announced, []);
  });

  it('also leaves while EchoDeck is down', async () => {
    const env = await idleRoom();
    env.api.failures = Array.from({ length: 50 }, () => httpError(502));
    await wait(env, IDLE_MS);
    assert.deepEqual(env.announced, [NOTICE]);
  });

  it('names the time that is set, and /play only when there are commands', async () => {
    for (const [idleLeaveSeconds, minutes] of [
      [60, '1 minute'],
      [90, '1.5 minutes'],
      [1200, '20 minutes'],
    ]) {
      const env = await idleRoom({ config: { idleLeaveSeconds, controlKey: null } });
      await wait(env, idleLeaveSeconds * 1000);
      assert.deepEqual(env.announced, [
        `Leaving the voice channel after ${minutes} of inactivity.`,
      ]);
    }
  });
});

describe('announcing', () => {
  const EMPTY = "Everyone left the voice channel, so I'm leaving.";
  const STOPPED = "Stopped, so I'm leaving the voice channel.";
  const stopRoom = (api) =>
    api.change((room) => Object.assign(room, { current: null, queue: [], isPaused: false }));

  async function emptyOut({ player, voice, clock }) {
    voice.humans = 0;
    await player.voiceChanged();
    clock.t += 300_000;
    await player.tick();
  }

  it('says when everyone has left, once', async () => {
    const env = make({ room: { current: 'a' } });
    await env.player.tick();
    await emptyOut(env);
    await env.player.tick();
    assert.deepEqual(env.announced, [EMPTY]);
  });

  it('gives one reason when it was idle and alone', async () => {
    const env = make({ room: { current: 'a', isPaused: true } });
    await env.player.tick();
    await emptyOut(env);
    assert.deepEqual(env.announced, [EMPTY]);
  });

  it('says when /stop makes it leave, but not if it was not there', async () => {
    const { player, api, announced } = make({ room: { current: 'a' } });
    await player.tick();
    stopRoom(api);
    await player.adopt(api.state(), { leaveIfIdle: true });
    await player.adopt(api.state(), { leaveIfIdle: true });
    assert.deepEqual(announced, [STOPPED]);
  });

  it('says nothing on shutdown', async () => {
    const { player, announced } = make({ room: { current: 'a' } });
    await player.tick();
    await player.shutdown();
    assert.deepEqual(announced, []);
  });

  for (const [how, announce] of [
    ['rejects', () => Promise.reject(new Error('Missing Permissions'))],
    [
      'throws',
      () => {
        throw new Error('Missing Permissions');
      },
    ],
  ]) {
    it(`carries on when sending ${how}: one warning, one try`, async () => {
      let tries = 0;
      const env = setup({ room: { current: 'a' } });
      const player = new Player({
        ...env,
        announce: () => {
          tries += 1;
          return announce();
        },
      });
      await player.tick();
      await emptyOut({ ...env, player });
      await player.tick();
      await player.tick();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(tries, 1);
      const warnings = env.lines.filter((line) => line.startsWith('warn'));
      assert.deepEqual(warnings, ["warn Couldn't announce that: Error: Missing Permissions"]);

      env.voice.humans = 1;
      await player.voiceChanged();
      assert.deepEqual(env.voice.events.slice(-2), ['join', 'play a']);
    });
  }

  it('is not held up by a message that never finishes sending', async () => {
    const env = setup({ room: { current: 'a' } });
    const player = new Player({ ...env, announce: () => new Promise(() => {}) });
    await player.tick();
    await emptyOut({ ...env, player });
    env.voice.humans = 1;
    await player.voiceChanged();
    assert.equal(env.voice.playing.track.id, 'a');
  });
});

describe('API errors', () => {
  it('backs off exponentially up to a minute', async () => {
    const { player, api, clock } = make({ room: { current: 'a' } });
    api.failures = Array.from({ length: 8 }, () => httpError(500));
    const waits = [];
    for (let i = 0; i < 8; i += 1) {
      const before = api.calls.length;
      let waited = 0;
      while (api.calls.length === before) {
        clock.t += 500;
        waited += 500;
        await player.tick();
      }
      waits.push(waited);
    }
    assert.deepEqual(waits, [500, 2500, 5000, 10000, 20000, 40000, MAX_BACKOFF_MS, MAX_BACKOFF_MS]);
  });

  it("honours a 429's Retry-After", async () => {
    const { player, api, clock } = make({ room: { current: 'a' } });
    api.failures.push(httpError(429, 20_000));
    await player.tick();
    clock.t += 19_999;
    await player.tick();
    assert.equal(api.calls.length, 1);
    clock.t += 1;
    await player.tick();
    assert.equal(api.calls.length, 2);
  });

  it('keeps going after an unexpected error in a step', async () => {
    const { player, voice, lines } = make({ room: { current: 'a' } });
    voice.humanCount = async () => {
      throw new Error('boom');
    };
    await player.tick();
    assert.match(lines.at(-1), /Player step failed: Error: boom/);
    voice.humanCount = async () => 1;
    await player.tick();
    assert.equal(voice.playing.track.id, 'a');
  });
});

describe('shutdown', () => {
  it('stops and leaves without reporting the track', async () => {
    const { player, api, voice } = make({ room: { current: 'a' } });
    await player.tick();
    await player.shutdown();
    await player.tick();
    assert.deepEqual(voice.events, ['join', 'play a', 'stop a', 'leave']);
    assert.deepEqual(api.advances, []);
    assert.equal(api.calls.length, 1);
  });
});

describe('preloading', () => {
  const PRELOAD_MS = 10_000;
  /** Song a is making sound, with b and c waiting. */
  async function playing(options = {}) {
    const env = make({ room: { current: 'a', queue: ['b', 'c'] }, ...options });
    await env.player.tick();
    await env.voice.start();
    env.voice.events.length = 0;
    return env;
  }
  async function preloading(options) {
    const env = await playing(options);
    env.clock.t += PRELOAD_MS;
    await env.player.tick();
    assert.deepEqual(env.voice.events, ['preload b']);
    env.voice.events.length = 0;
    return env;
  }

  it('gets the next song ready once, after the current one has played for a while', async () => {
    const { player, voice, clock } = await playing();
    clock.t += PRELOAD_MS - 1;
    await player.tick();
    assert.deepEqual(voice.events, []);
    clock.t += 1;
    await player.tick();
    await player.tick();
    assert.deepEqual(voice.events, ['preload b']);
    await voice.end();
    assert.deepEqual(voice.events, ['preload b', 'play b']); // not dropped in between
  });

  it('keeps it for a skip', async () => {
    const { player, api, voice } = await preloading();
    api.change((room) => (room.current = room.queue.shift()));
    await player.tick();
    assert.deepEqual(voice.events, ['stop a', 'play b']);
  });

  it('replaces it when something else becomes next', async () => {
    const { player, api, voice } = await preloading();
    api.change((room) => room.queue.push(track('d')));
    await player.tick();
    assert.deepEqual(voice.events, []);
    api.change((room) => room.queue.reverse());
    await player.tick();
    assert.deepEqual(voice.events, ['drop preload', 'preload d']);
  });

  it('drops it when the queue is cleared, also while paused', async () => {
    for (const isPaused of [false, true]) {
      const { player, api, voice } = await preloading();
      api.change((room) => Object.assign(room, { queue: [], isPaused }));
      await player.tick();
      assert.deepEqual(voice.events, [...(isPaused ? ['pause'] : []), 'drop preload']);
    }
  });

  it('drops it when the room is stopped, and when leaving', async () => {
    const stopped = await preloading();
    stopped.api.change((room) => Object.assign(room, { current: null, queue: [] }));
    await stopped.player.tick();
    assert.deepEqual(stopped.voice.events, ['stop a', 'drop preload']);

    const alone = await preloading({ config: { emptyGraceSeconds: 0 } });
    alone.voice.humans = 0;
    await alone.player.voiceChanged();
    assert.deepEqual(alone.voice.events, ['stop a', 'drop preload', 'leave']);
  });

  it('waits while paused, before there is sound, when off, and for an older EchoDeck', async () => {
    const paused = await playing();
    paused.api.change((room) => (room.isPaused = true));
    const silent = make({ room: { current: 'a', queue: ['b'] } });
    await silent.player.tick();
    const off = await playing({ config: { preloadAfterSeconds: 0 } });
    const older = await playing();
    const { state } = older.api;
    older.api.state = function () {
      const full = state.call(this);
      return { ...full, next: full.next.map(({ id, title }) => ({ id, title })) };
    };
    older.api.change(() => {});
    for (const { player, voice, clock } of [paused, silent, off, older]) {
      clock.t += PRELOAD_MS;
      await player.tick();
      assert.ok(!voice.events.some((event) => event.startsWith('preload')));
    }
  });

  it('plays on when preloading throws', async () => {
    const { player, voice, clock, lines } = await playing();
    voice.preload = () => {
      throw new Error('Not a YouTube video id');
    };
    clock.t += PRELOAD_MS;
    await player.tick();
    await player.tick();
    assert.equal(lines.filter((line) => /Couldn't preload/.test(line)).length, 1);
    await voice.end();
    assert.deepEqual(voice.events, ['play b']);
  });
});

describe('timing in the log', () => {
  const timings = (lines) =>
    lines.filter((l) => l.startsWith('info First audio')).map((l) => l.slice(18));

  it('gives the time to load, and the silence since the last song', async () => {
    const { player, voice, clock, lines } = make({ room: { current: 'a', queue: ['b', 'c'] } });
    await player.tick();
    clock.t += 3000;
    await voice.start();
    const endedAt = clock.t;
    clock.t += 200; // yt-dlp's exit, and EchoDeck's answer
    await voice.end({ endedAt });
    clock.t += 20;
    await voice.start({ preloaded: true });
    assert.deepEqual(timings(lines), [
      '3000 ms to load',
      '20 ms to load (preloaded), 220 ms after the last track ended',
    ]);
  });

  it('counts songs that would not play as silence, but not a skip or an empty queue', async () => {
    const { player, api, voice, clock, lines, pass } = make({
      room: { current: 'a', queue: ['b', 'c', 'd'] },
    });
    await player.tick();
    await voice.start();
    await voice.end();
    await voice.end({ failed: true });
    await pass(RETRY_DELAY_MS);
    await voice.end({ failed: true });
    clock.t += 100;
    await voice.start();
    assert.equal(
      timings(lines).at(-1),
      `100 ms to load, ${RETRY_DELAY_MS + 100} ms after the last track ended`,
    );

    api.change((room) => (room.current = room.queue.shift()));
    await player.tick();
    await voice.start();
    assert.equal(timings(lines).at(-1), '0 ms to load');
    await voice.end();
    clock.t += 60_000;
    api.change((room) => (room.current = track('e')));
    await player.tick();
    await voice.start();
    assert.equal(timings(lines).at(-1), '0 ms to load');
  });
});
