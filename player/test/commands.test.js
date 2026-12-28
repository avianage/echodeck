import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { MessageFlags } from 'discord.js';
import { LISTING_TTL_MS, RATE_WINDOW_MS } from '../src/actions.js';
import { createControlApi } from '../src/api.js';
import { COMMAND_DEFINITIONS, createCommandHandler, registerCommands } from '../src/commands.js';
import { createLogger } from '../src/log.js';

const KEY = `ed_89abcdef_${'C'.repeat(43)}`;
const GUILD = '123456789012345678';
const VOICE = '223456789012345678';
const TEXT = '323456789012345678';
const USER = '423456789012345678';
const LOOKUPS = ['queue', 'nowplaying', 'status'];
const NEED_VOICE = [
  'play',
  'playlist',
  'skip',
  'pause',
  'resume',
  'shuffle',
  'remove',
  'clear',
  'stop',
];
const PUBLIC = NEED_VOICE.filter((name) => name !== 'remove');
const NAMES = [...LOOKUPS, ...NEED_VOICE];

const song = (id, title = `Title ${id}`) => ({ id, title });
const state = { version: 2, current: null, isPaused: false, queueLength: 0, next: [] };
const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers });

/**
 * A command as discord.js presents it, with Discord's rule: it can be
 * acknowledged once, by reply() or deferReply(), and again is error 40060.
 *
 * `discord` makes Discord misbehave:
 *  - 'resent': it accepts the acknowledgement but the answer is lost, so
 *    discord.js sends it again and throws the 40060 that comes back.
 *  - 'other process': something else has already acknowledged it.
 *  - 'expired': it no longer knows the interaction.
 *  - 'delete fails': the reply can't be deleted.
 *  - 'already deleted': deleting works, but was sent twice, so it reports 10008.
 *  - 'down': after the acknowledgement, nothing works.
 */
class FakeInteraction {
  id = '5';
  deferred = false;
  replied = false;
  content = null; // what the user sees; null while it says "thinking..."
  ephemeral = null;
  acknowledgements = 0;
  answers = 0;
  original = 'none'; // the first reply: none, thinking, shown or deleted
  onAcknowledge = () => {};
  client = { rest: new EventEmitter() };

  constructor({ name, user = USER, guildId = GUILD, channelId = TEXT, options = {}, discord }) {
    Object.assign(this, { commandName: name, guildId, channelId, discord, user: { id: user } });
    this.user.username = 'sam_01';
    this.member = { displayName: 'Sam' };
    this.options = { getString: (key) => options[key], getInteger: (key) => options[key] };
    if (discord === 'other process') this.acknowledgements = 1;
  }

  isChatInputCommand() {
    return true;
  }

  #respond(retries) {
    const path = `/interactions/${this.id}/token/callback`;
    this.client.rest.emit('response', { path, retries });
  }

  #acknowledge(flags) {
    if (this.discord === 'expired') {
      this.#respond(0);
      throw Object.assign(new Error('Unknown interaction'), { code: 10062 });
    }
    if (this.acknowledgements > 0) {
      this.#respond(0);
      throw alreadyAcknowledged();
    }
    this.acknowledgements += 1;
    this.ephemeral = flags === MessageFlags.Ephemeral;
    this.visibleTo = this.ephemeral ? 'user' : 'everyone';
    this.original = 'thinking';
    this.onAcknowledge();
    if (this.discord === 'resent') {
      this.#respond(0);
      this.#respond(1);
      return alreadyAcknowledged(); // thrown by the caller, once the message is up
    }
    return null;
  }

  #show({ content, allowedMentions }) {
    assert.equal(typeof content, 'string');
    assert.deepEqual(allowedMentions, { parse: [] });
    this.content = content;
    this.answers += 1;
    if (this.original === 'thinking') this.original = 'shown';
  }

  #needsReply() {
    if (!this.deferred && !this.replied) throw new Error('The reply has not been sent yet');
    if (this.discord === 'down') throw new Error('Discord is down');
  }

  async deferReply({ flags }) {
    const lost = this.#acknowledge(flags);
    if (lost) throw lost;
    this.deferred = true;
  }

  async reply(message) {
    const lost = this.#acknowledge(message.flags);
    this.#show(message);
    if (lost) throw lost;
    this.replied = true;
  }

  async editReply(message) {
    this.#needsReply();
    assert.notEqual(this.original, 'deleted');
    this.#show(message);
    this.replied = true;
  }

  async deleteReply() {
    this.#needsReply();
    if (this.discord === 'delete fails') throw new Error('Missing Access');
    this.original = 'deleted';
    this.visibleTo = null;
    if (this.discord === 'already deleted') {
      throw Object.assign(new Error('Unknown Message'), { code: 10008 });
    }
  }

  async followUp(message) {
    this.#needsReply();
    // While the first reply says "thinking...", Discord puts a follow-up there
    // instead, and it stays as public or private as that reply was.
    if (this.original !== 'thinking') {
      this.visibleTo = message.flags === MessageFlags.Ephemeral ? 'user' : 'everyone';
    }
    this.#show(message);
  }
}
const alreadyAcknowledged = () =>
  Object.assign(new Error('Interaction has already been acknowledged.'), { code: 40060 });

const STATUS = {
  room: { title: 'Title cur', isPaused: false, queueLength: 2, upToDate: true },
  voice: { channelName: 'Music', connected: true, humans: 3 },
  uptimeSeconds: 100_000,
};

/** The real handler and API client, with a fake EchoDeck, player and Discord around them. */
function setup({
  responses = [],
  current = song('cur'),
  inVoice = true,
  config = {},
  status = async () => STATUS,
} = {}) {
  const requests = [];
  const adopted = [];
  const commandsNoticed = [];
  const activity = []; // how many requests had been sent at each sign of activity
  const deferredAfter = []; // how many requests had been sent when each reply was deferred
  const lines = [];
  const clock = { t: 1_000_000 };
  const now = () => clock.t;
  const fetchImpl = async (url, init) => {
    const path = url.replace('https://e.test/api/agent/v1', '');
    requests.push({
      call: `${init.method ?? 'GET'} ${path}`,
      body: init.body && JSON.parse(init.body),
      init,
    });
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(init) : next;
  };
  const handle = createCommandHandler({
    control: createControlApi({ baseUrl: 'https://e.test', controlKey: KEY, fetchImpl, now }),
    player: {
      current,
      activity: async () => activity.push(requests.length),
      onActivity: () => commandsNoticed.push(clock.t),
      adopt: async (s, options) => adopted.push(options ? [s, options] : s),
    },
    voiceChannelOf: () => (inVoice ? VOICE : undefined),
    status,
    config: {
      guildId: GUILD,
      voiceChannelId: VOICE,
      commandChannelId: null,
      allowedUserIds: null,
      commandRateLimit: 5,
      ...config,
    },
    log: createLogger({ write: (line) => lines.push(line) }),
    now,
  });

  /**
   * Runs a command; returns what the user ends up seeing. Every run checks that
   * the handler doesn't throw and that there is one acknowledgement and one
   * answer, unless Discord is told to fail (see FakeInteraction).
   */
  async function run(name, { user, guildId, channelId, discord, member, ...options } = {}) {
    const interaction = new FakeInteraction({ name, user, guildId, channelId, options, discord });
    if (member) interaction.member = member;
    interaction.onAcknowledge = () => deferredAfter.push(requests.length);
    await handle(interaction);
    if (!discord) {
      assert.equal(interaction.acknowledgements, 1, name);
      assert.equal(interaction.answers, 1, name);
      assert.notEqual(interaction.original, 'thinking', name);
    }
    assert.equal(interaction.client.rest.listenerCount('response'), 0);
    const { deferred, content, visibleTo } = interaction;
    return { deferred, content, ephemeral: visibleTo === 'user' };
  }
  return { activity, commandsNoticed, deferredAfter, run, handle, requests, adopted, lines, clock };
}

/** Options that make each command valid. */
const PLAYLIST = 'https://www.youtube.com/playlist?list=PL1';
const OPTIONS = {
  play: { query: 'a song' },
  playlist: { url: PLAYLIST },
  remove: { position: 1 },
};

describe('who may use commands', () => {
  async function refused(setupOptions, runOptions, message, names = NAMES) {
    for (const name of names) {
      const { run, requests } = setup(setupOptions);
      const seen = await run(name, { ...OPTIONS[name], ...runOptions });
      assert.match(seen.content, message, name);
      assert.equal(seen.ephemeral, true, name);
      assert.equal(seen.deferred, false, name);
      assert.deepEqual(requests, [], name);
    }
  }

  it('refuses another server, and direct messages', async () => {
    await refused({}, { guildId: '999999999999999999' }, /don't work in this server/);
    await refused({}, { guildId: null }, /don't work in this server/);
  });

  it('refuses another channel when one is set', async () => {
    const config = { commandChannelId: '888888888888888888' };
    await refused({ config }, {}, /Use music commands in <#888888888888888888>/);
  });

  it('refuses people who are not on the allowlist', async () => {
    const config = { allowedUserIds: ['777777777777777777'] };
    await refused({ config }, {}, /not allowed/);
  });

  it('accepts the set channel and people on the allowlist', async () => {
    const config = { commandChannelId: TEXT, allowedUserIds: [USER] };
    const { run } = setup({ config, responses: [json(200, state)] });
    assert.equal((await run('pause')).content, 'Sam: Paused.');
  });

  it('refuses changes from outside the voice channel', async () => {
    await refused({ inVoice: false }, {}, /Join <#223456789012345678> first/, NEED_VOICE);
  });

  it('lets anyone look from outside the voice channel', async () => {
    const responses = [json(200, { queue: [] }), json(200, { nowPlaying: null })];
    const { run } = setup({ inVoice: false, responses });
    assert.equal((await run('queue')).content, 'The queue is empty.');
    assert.equal((await run('nowplaying')).content, 'Nothing is playing.');
  });

  it('ignores other interactions', async () => {
    const { handle, requests } = setup();
    await handle({ isChatInputCommand: () => false });
    assert.deepEqual(requests, []);
  });
});

describe('rate limit', () => {
  it('allows 5 commands in 10 s for each user', async () => {
    const responses = Array.from({ length: 7 }, () => json(200, state));
    const { run, requests, clock } = setup({ responses });
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await run('pause')).content, 'Sam: Paused.');
      clock.t += 1000;
    }
    const sixth = await run('pause');
    assert.match(sixth.content, /too fast/);
    assert.equal(sixth.ephemeral, true);
    assert.equal(requests.length, 5);

    assert.equal((await run('pause', { user: '1' })).content, 'Sam: Paused.'); // someone else
    clock.t += RATE_WINDOW_MS - 5000; // the first one has left the window
    assert.equal((await run('pause')).content, 'Sam: Paused.');
    assert.match((await run('pause')).content, /too fast/);
  });

  it('follows COMMAND_RATE_LIMIT', async () => {
    const { run } = setup({ config: { commandRateLimit: 1 }, responses: [json(200, state)] });
    await run('pause');
    assert.match((await run('pause')).content, /too fast/);
  });
});

describe('commands', () => {
  it('/play adds the query', async () => {
    const { run, requests, lines } = setup({
      responses: [json(201, { stream: song('n', 'New') })],
    });
    const seen = await run('play', { query: 'new song' });
    assert.deepEqual(seen, {
      deferred: true,
      content: 'Sam: Added `New` to the queue.',
      ephemeral: false,
    });
    assert.equal(requests[0].call, 'POST /queue');
    assert.deepEqual(requests[0].body, { query: 'new song' });
    assert.equal(requests[0].init.headers.authorization, `Bearer ${KEY}`);
    assert.equal(requests[0].init.redirect, 'manual');
    assert.ok(requests[0].init.signal);
    assert.ok(!lines.join('').includes('new song'));
  });

  it('/queue shows the first 10 and the total', async () => {
    const queue = Array.from({ length: 12 }, (_, i) => song(`s${i + 1}`));
    const { run, requests } = setup({ responses: [json(200, { queue })] });
    const seen = await run('queue');
    const lines = seen.content.split('\n');
    assert.equal(lines[0], '12 songs in the queue, first 10 shown:');
    assert.equal(lines[1], '1. `Title s1`');
    assert.equal(lines.at(-1), '10. `Title s10`');
    assert.equal(lines.length, 11);
    assert.equal(seen.ephemeral, true);
    assert.equal(requests[0].call, 'GET /queue');
  });

  it('/nowplaying shows the song and whether it is paused', async () => {
    const { run, requests } = setup({
      responses: [
        json(200, { nowPlaying: { ...song('a'), isPaused: false } }),
        json(200, { nowPlaying: { ...song('a'), isPaused: true } }),
      ],
    });
    assert.equal((await run('nowplaying')).content, 'Now playing: `Title a`');
    assert.equal((await run('nowplaying')).content, 'Paused: `Title a`');
    assert.equal(requests[0].call, 'GET /now-playing');
  });

  it("/skip skips the player's current track and passes the new state on", async () => {
    const { run, requests, adopted } = setup({ responses: [json(200, state)] });
    assert.equal((await run('skip')).content, 'Sam: Skipped `Title cur`.');
    assert.equal(requests[0].call, 'POST /skip');
    assert.deepEqual(requests[0].body, { fromStreamId: 'cur' });
    assert.deepEqual(adopted, [state]);
  });

  it('/skip with nothing playing sends nothing', async () => {
    const { run, requests } = setup({ current: null });
    const seen = await run('skip');
    assert.equal(seen.content, 'Nothing is playing.');
    assert.equal(seen.ephemeral, true);
    assert.deepEqual(requests, []);
  });

  for (const [name, reply] of [
    ['pause', 'Sam: Paused.'],
    ['resume', 'Sam: Resumed.'],
  ]) {
    it(`/${name} sets the playback state`, async () => {
      const { run, requests, adopted } = setup({ responses: [json(200, state)] });
      assert.equal((await run(name)).content, reply);
      assert.equal(requests[0].call, 'POST /playback');
      assert.deepEqual(requests[0].body, { action: name });
      assert.deepEqual(adopted, [state]);
    });
  }

  it('/shuffle gives the new order, and /remove then uses that', async () => {
    const order = ['c', 'a', 'f', 'b', 'e', 'd'].map((id) => song(id));
    const { run, requests } = setup({
      responses: [
        json(200, { queue: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => song(id)) }),
        json(200, { shuffled: 6, next: order }),
        json(200, { queue: order }),
        new Response(null, { status: 204 }),
      ],
    });
    await run('queue');
    const seen = await run('shuffle');
    assert.equal(
      seen.content,
      'Sam: Shuffled 6 songs. Next up:\n1. `Title c`\n2. `Title a`\n3. `Title f`\n4. `Title b`\n5. `Title e`',
    );
    assert.equal(seen.ephemeral, false);
    assert.deepEqual([requests[1].call, requests[1].body], ['POST /shuffle', {}]);
    await run('remove', { position: 1 });
    assert.equal(requests.at(-1).call, 'DELETE /queue/c');
  });

  it('/shuffle says when there is nothing to shuffle', async () => {
    const { run } = setup({ responses: [json(200, { shuffled: 0, next: [] })] });
    assert.equal((await run('shuffle')).content, 'Sam: The queue is empty.');
  });

  it('/remove finds the position in the current queue', async () => {
    const { run, requests } = setup({
      responses: [
        json(200, { queue: [song('a'), song('b/../x')] }),
        new Response(null, { status: 204 }),
      ],
    });
    assert.equal((await run('remove', { position: 2 })).content, 'Removed `Title b/../x`.');
    assert.deepEqual(
      requests.map(({ call }) => call),
      ['GET /queue', 'DELETE /queue/b%2F..%2Fx'],
    );
  });

  it('/remove means the list this person saw, until it is too old', async () => {
    const gone = () => new Response(null, { status: 204 });
    const { run, requests, clock } = setup({
      responses: [
        json(200, { queue: [song('a'), song('b')] }),
        gone(),
        json(200, { queue: [song('c')] }), // for someone who hasn't run /queue
        gone(),
        json(200, { queue: [song('d')] }), // the first list has expired
        gone(),
      ],
    });
    await run('queue');
    await run('remove', { position: 1 });
    await run('remove', { position: 1, user: '1' });
    clock.t += LISTING_TTL_MS;
    await run('remove', { position: 1 });
    assert.deepEqual(
      requests.map(({ call }) => call).filter((call) => call.startsWith('DELETE')),
      ['DELETE /queue/a', 'DELETE /queue/c', 'DELETE /queue/d'],
    );
  });

  it('/remove refuses a position that does not exist', async () => {
    const { run, requests } = setup({ responses: [json(200, { queue: [song('a')] })] });
    const seen = await run('remove', { position: 2 });
    assert.match(seen.content, /no song at position 2/);
    assert.equal(seen.ephemeral, true);
    assert.equal(requests.length, 1);
  });

  describe('/playlist', () => {
    const NONE = { blocked: 0, duplicate: 0, unresolved: 0, queueFull: 0 };
    const answer = (added, skipped = {}, rest = {}) =>
      json(201, {
        added,
        skipped: { ...NONE, ...skipped },
        totalFound: added + Object.values(skipped).reduce((a, b) => a + b, 0),
        queueLength: added,
        titles: Array.from({ length: Math.min(added, 5) }, (_, i) => `T${i + 1}`),
        ...rest,
      });
    const reply = async (response) =>
      (await setup({ responses: [response] }).run('playlist', OPTIONS.playlist)).content;

    it('sends the link after deferring, and allows it 30 s', async (t) => {
      const timeouts = t.mock.method(AbortSignal, 'timeout').mock;
      const { run, requests, deferredAfter } = setup({
        responses: [answer(1), json(200, { removed: 0 }), json(200, state)],
      });
      const seen = await run('playlist', { url: PLAYLIST });
      assert.equal(seen.deferred, true);
      assert.equal(seen.ephemeral, false);
      assert.deepEqual(deferredAfter, [0]);
      assert.equal(requests[0].call, 'POST /queue/playlist');
      assert.deepEqual(requests[0].body, { url: PLAYLIST });

      await run('clear');
      await run('stop');
      assert.deepEqual(
        timeouts.calls.map((call) => call.arguments[0]),
        [30_000, 10_000, 10_000],
      );
    });

    it('shows the first 3 titles', async () => {
      assert.equal(
        await reply(answer(5)),
        'Sam: Added 5 songs from the playlist.\n`T1`, `T2`, `T3` and 2 more',
      );
      assert.equal(await reply(answer(1)), 'Sam: Added 1 song from the playlist.\n`T1`');
    });

    it('says why songs were skipped', async () => {
      const skipped = { blocked: 1, duplicate: 2, unresolved: 3, queueFull: 4 };
      assert.equal(
        await reply(answer(2, skipped, { totalFound: 42 })),
        "Sam: Added 2 songs from the playlist.\nSkipped 40: 1 blocked, 2 already queued, 3 not found, 4 didn't fit in the queue, 30 over the limit for one playlist.\n`T1`, `T2`",
      );
      assert.equal(
        await reply(answer(0, { duplicate: 2 })),
        'Sam: No songs were added.\nSkipped 2: 2 already queued.',
      );
    });

    it('cleans the titles and stays within a Discord message', async () => {
      const titles = ['a`b\n@everyone', ...Array.from({ length: 4 }, () => 'x'.repeat(500))];
      const content = await reply(answer(5, {}, { titles }));
      assert.match(content, /`a'b @everyone`, `x{80}`, `x{80}` and 2 more$/);
      assert.ok(content.length < 2000);
    });
  });

  it('/clear says how many songs went and that the current one stays', async () => {
    const { run, requests, adopted } = setup({ responses: [json(200, { removed: 4 })] });
    assert.deepEqual(await run('clear'), {
      deferred: true,
      content: 'Sam: Removed 4 songs from the queue. The current song keeps playing.',
      ephemeral: false,
    });
    assert.equal(requests[0].call, 'DELETE /queue');
    assert.deepEqual(adopted, []); // playback isn't touched
  });

  it('/clear with nothing playing, or nothing waiting', async () => {
    const responses = [json(200, { removed: 1 }), json(200, { removed: 0 })];
    const { run } = setup({ responses, current: null });
    assert.equal((await run('clear')).content, 'Sam: Removed 1 song from the queue.');
    assert.equal((await run('clear')).content, 'Sam: The queue is already empty.');
  });

  it('/stop hands the new state to the player, to act on at once and leave', async () => {
    const stopped = { ...state, removed: 3 };
    const { run, requests, adopted } = setup({ responses: [json(200, stopped)] });
    assert.deepEqual(await run('stop'), {
      deferred: true,
      content: 'Sam: Stopped the music and emptied the queue.',
      ephemeral: false,
    });
    assert.equal(requests[0].call, 'POST /stop');
    assert.deepEqual(requests[0].body, {});
    assert.deepEqual(adopted, [[stopped, { leaveIfIdle: true }]]);
  });

  it('/play and /playlist count as activity, but only when they add something', async () => {
    const playlist = (added) =>
      json(201, {
        added,
        skipped: { blocked: 0, duplicate: 1 - added, unresolved: 0, queueFull: 0 },
        totalFound: 1,
        titles: [],
      });
    const { run, activity } = setup({
      responses: [json(201, { stream: song('n') }), playlist(1), playlist(0), json(404, {})],
    });
    await run('play', OPTIONS.play);
    await run('playlist', OPTIONS.playlist);
    await run('playlist', OPTIONS.playlist);
    await run('play', OPTIONS.play);
    assert.deepEqual(activity, [1, 2]);
  });

  it('count as activity for the queue expiry, unless refused', async () => {
    const { run, commandsNoticed } = setup({ inVoice: false });
    await run('status');
    assert.equal(commandsNoticed.length, 1);
    await run('stop');
    assert.equal(commandsNoticed.length, 1);
  });

  it('cleans titles before showing them', async () => {
    const title = `\`@everyone\`\n[x](https://evil.test)\u202e${'🎵'.repeat(100)}`;
    const { run } = setup({ responses: [json(201, { stream: song('n', title) })] });
    const { content } = await run('play', { query: 'x' });
    const shown = /^Sam: Added `([^`\n\u202e]*)` to the queue\.$/.exec(content)?.[1];
    assert.ok(shown?.startsWith("'@everyone' [x](https://evil.test) 🎵"), content);
    assert.equal([...shown].length, 80);
    assert.ok(shown.isWellFormed());
  });
});

describe('/status', () => {
  const text = async (status) => {
    const { run, requests } = setup({ inVoice: false, status: async () => status });
    const seen = await run('status');
    assert.equal(seen.ephemeral, true);
    assert.deepEqual(requests, []);
    return seen.content.split('\n');
  };

  it('shows a playing room with the bot in the channel', async () => {
    assert.deepEqual(await text(STATUS), [
      'Now playing: `Title cur`',
      'Queue: 2 songs',
      "Voice channel: I'm in Music, with 3 people there",
      'Uptime: 1d 3h 46m',
    ]);
  });

  it('shows a paused room with the bot elsewhere', async () => {
    const lines = await text({
      room: { ...STATUS.room, isPaused: true, queueLength: 1 },
      voice: { channelName: 'Music *VIP*', connected: false, humans: 1 },
      uptimeSeconds: 42,
    });
    assert.deepEqual(lines, [
      'Paused: `Title cur`',
      'Queue: 1 song',
      "Voice channel: I'm not in Music \\*VIP\\*, with 1 person there",
      'Uptime: 42s',
    ]);
  });

  it('shows an idle room, and one it cannot see', async () => {
    const idle = { title: null, isPaused: false, queueLength: 0, upToDate: true };
    assert.deepEqual((await text({ ...STATUS, room: idle })).slice(0, 2), [
      'Nothing is playing.',
      'Queue: 0 songs',
    ]);
    const old = await text({ ...STATUS, room: { ...idle, upToDate: false } });
    assert.match(old[0], /isn't answering/);
    const unknown = await text({ ...STATUS, room: null, uptimeSeconds: 3600 });
    assert.match(unknown[0], /hasn't answered yet/);
    assert.equal(unknown.at(-1), 'Uptime: 1h');
  });

  it('answers privately when it fails', async () => {
    const { run } = setup({ status: () => Promise.reject(new Error('boom')) });
    const seen = await run('status');
    assert.equal(seen.ephemeral, true);
    assert.match(seen.content, /Something went wrong/);
  });
});

describe('error replies', () => {
  const timeout = Object.assign(new Error('late'), { name: 'TimeoutError' });
  const cases = [
    ['play', json(400, { message: 'Queue is full (200 songs max).' }), 'Queue is full.'],
    [
      'play',
      json(400, { message: 'This video is blocked or has embed restrictions.' }),
      'That song is blocked.',
    ],
    ['play', json(400, { message: 'Unsupported link. Use a' }), /only add a YouTube video/],
    ['play', json(404, { message: 'Could not find a matching track.' }), /couldn't find/],
    ['play', timeout, /Check \/queue before trying again/],
    ['playlist', json(400, { message: 'Queue is full (200 songs max).' }), 'Queue is full.'],
    ['playlist', json(400, { message: 'Unsupported link. Use an' }), /isn't a .* playlist link/],
    ['playlist', json(404, { message: 'Could not load' }), /couldn't load that playlist/],
    ['playlist', json(503, { message: 'took too long' }), /Try again later/],
    ['playlist', timeout, /Check \/queue before trying again/],
    ['playlist', json(403, { message: 'Creator access required.' }), /check its EchoDeck key/],
    ['playlist', json(500, {}), /isn't responding/],
    ['playlist', json(201, { added: 1 }), /Check \/queue before trying again/],
    ['clear', json(500, {}), /isn't responding/],
    ['clear', json(200, {}), /isn't responding/],
    ['stop', json(500, {}), /isn't responding/],
    ['stop', timeout, /isn't responding/],
    ['skip', json(409, { message: 'That track is no longer playing' }), /already over/],
    ['pause', json(409, { message: 'Nothing is playing' }), 'Nothing is playing.'],
    ['resume', json(409, { message: 'Nothing is playing' }), 'Nothing is playing.'],
    ['queue', json(401, { message: 'Invalid or missing API key' }), /check its EchoDeck key/],
    ['skip', json(403, { message: 'API key lacks scope: x' }), /check its EchoDeck key/],
    ['nowplaying', json(500, { message: 'secret detail' }), /isn't responding/],
    ['pause', new Response(null, { status: 302 }), /isn't responding/],
    ['queue', json(200, { queue: 'x' }), /isn't responding/],
    ['pause', json(200, { ok: true }), /isn't responding/],
  ];
  for (const [name, response, expected] of cases) {
    const what = response.status ?? response.name;
    it(`/${name}: ${what} becomes ${expected}`, async () => {
      const { run, lines } = setup({ responses: [response] });
      const seen = await run(name, OPTIONS[name]);
      if (expected instanceof RegExp) assert.match(seen.content, expected);
      else assert.equal(seen.content, expected);
      assert.equal(seen.ephemeral, true);
      assert.ok(!seen.content.includes('secret detail'));
      assert.match(lines[0], new RegExp(`warn /${name} failed`));
    });
  }

  it('/remove: a song that has gone', async () => {
    const responses = [
      json(200, { queue: [song('a')] }),
      json(404, { message: 'Track not found' }),
    ];
    const { run } = setup({ responses });
    const seen = await run('remove', { position: 1 });
    assert.equal(seen.content, 'That song is no longer in the queue.');
    assert.equal(seen.ephemeral, true);
  });

  it('waits out Retry-After before sending anything else', async () => {
    const responses = [json(429, {}, { 'retry-after': '17' }), json(200, state)];
    const { run, requests, clock } = setup({ responses });
    assert.equal((await run('pause')).content, 'Too many requests. Try again in 17s.');
    clock.t += 16_000;
    assert.equal((await run('pause')).content, 'Too many requests. Try again in 1s.');
    assert.equal(requests.length, 1);
    clock.t += 1000;
    assert.equal((await run('pause')).content, 'Sam: Paused.');
  });

  it('never shows or logs the key', async () => {
    const { run, lines } = setup({ responses: [json(400, { message: `bad key ${KEY}` })] });
    const seen = await run('play', OPTIONS.play);
    assert.ok(!seen.content.includes(KEY));
    assert.ok(lines.length > 0 && !lines.join('').includes(KEY));
  });
});

describe('registration', () => {
  function fakeGuild(fail) {
    const sets = [];
    const set = async (commands) => {
      sets.push(commands);
      if (fail) throw new Error('Missing Access');
    };
    return { sets, guild: { commands: { set } } };
  }
  function logger() {
    const lines = [];
    return { lines, log: createLogger({ write: (line) => lines.push(line) }) };
  }

  it('overwrites the commands of the server with ours', async () => {
    const { guild, sets } = fakeGuild();
    const { log, lines } = logger();
    await registerCommands({ guild, config: { controlKey: KEY }, log });
    assert.deepEqual(sets, [COMMAND_DEFINITIONS]);
    assert.deepEqual(sets[0].map(({ name }) => name).sort(), NAMES.toSorted());
    const { options } = COMMAND_DEFINITIONS.find(({ name }) => name === 'remove');
    assert.equal(options[0].min_value, 1);
    assert.equal(options[0].required, true);
    assert.ok(!lines.join('').includes(KEY));
  });

  for (const fail of [false, true]) {
    it(`registers none without the key${fail ? ', even if clearing fails' : ''}`, async () => {
      const { guild, sets } = fakeGuild(fail);
      const { log, lines } = logger();
      await registerCommands({ guild, config: { controlKey: null }, log });
      assert.deepEqual(sets, [[]]);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /ECHODECK_CONTROL_KEY is not set/);
    });
  }

  it('keeps going when Discord refuses', async () => {
    const { guild } = fakeGuild(true);
    const { log, lines } = logger();
    await registerCommands({ guild, config: { controlKey: KEY }, log });
    assert.match(lines[0], /error Couldn't register the slash commands: Error: Missing Access/);
  });
});

describe('answering', () => {
  const playlistResult = {
    added: 1,
    skipped: { blocked: 0, duplicate: 0, unresolved: 0, queueFull: 0 },
    totalFound: 1,
    queueLength: 1,
    titles: ['T'],
  };
  /** The replies EchoDeck sends when each command succeeds. */
  const SUCCESS = {
    play: () => [json(201, { stream: song('n') })],
    playlist: () => [json(201, playlistResult)],
    queue: () => [json(200, { queue: [song('a')] })],
    nowplaying: () => [json(200, { nowPlaying: song('a') })],
    skip: () => [json(200, state)],
    pause: () => [json(200, state)],
    resume: () => [json(200, state)],
    shuffle: () => [json(200, { shuffled: 1, next: [song('a')] })],
    remove: () => [json(200, { queue: [song('a')] }), new Response(null, { status: 204 })],
    clear: () => [json(200, { removed: 1 })],
    stop: () => [json(200, state)],
    status: () => [],
  };
  const USES_API = NAMES.filter((name) => name !== 'status');
  const LINE = (name, outcome) =>
    new RegExp(`info /${name} by user ${USER}: ${outcome}, \\d+ ms\n$`);

  // run() itself checks for one acknowledgement, one answer and no throw.
  for (const name of USES_API) {
    it(`/${name} is acknowledged and answered once, whatever EchoDeck does`, async () => {
      const ok = setup({ responses: SUCCESS[name]() });
      const answer = await ok.run(name, OPTIONS[name]);
      assert.equal(answer.ephemeral, !PUBLIC.includes(name));
      assert.equal(answer.content.startsWith('Sam: '), PUBLIC.includes(name));
      assert.equal(ok.lines.length, 1);
      assert.match(ok.lines[0], LINE(name, 'ok'));

      const failures = [400, 401, 403, 404, 409, 429, 500, 503].map((status) => json(status, {}));
      failures.push(new Response('<html>', { status: 502 }), json(200, null), new Error('reset'));
      for (const failure of failures) {
        const { run, lines } = setup({ responses: [failure] });
        const seen = await run(name, OPTIONS[name]);
        assert.equal(seen.ephemeral, true);
        assert.ok(!seen.content.includes('Sam'));
        assert.equal(lines.length, 2);
        assert.match(lines[0], new RegExp(`warn /${name} failed: ApiError: `));
        assert.match(lines[1], LINE(name, 'failed'));
      }

      const refused = setup({ config: { allowedUserIds: ['1'] } });
      await refused.run(name, OPTIONS[name]);
      assert.equal(refused.lines.length, 1);
      assert.match(refused.lines[0], LINE(name, 'refused'));
    });

    it(`/${name} is answered when EchoDeck never replies`, async (t) => {
      const timeouts = [];
      // Expires at once, whatever the limit, but the way AbortSignal.timeout does.
      t.mock.method(AbortSignal, 'timeout', (ms) => {
        timeouts.push(ms);
        const controller = new AbortController();
        setImmediate(() => controller.abort(new DOMException('late', 'TimeoutError')));
        return controller.signal;
      });
      const hang = ({ signal }) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      const { run, lines } = setup({ responses: [hang] });
      const { content } = await run(name, OPTIONS[name]);
      const adds = name === 'play' || name === 'playlist';
      assert.deepEqual(timeouts, [adds ? 30_000 : 10_000]);
      assert.match(content, adds ? /Check \/queue before trying again/ : /isn't responding/);
      assert.match(lines[0], new RegExp(`warn /${name} failed: ApiError: EchoDeck timed out`));
    });

    it(`/${name} runs once and is answered when discord.js sends the deferral twice`, async () => {
      const { run, lines, requests } = setup({ responses: SUCCESS[name]() });
      const seen = await run(name, { ...OPTIONS[name], discord: 'resent' });
      assert.equal(typeof seen.content, 'string');
      assert.equal(seen.ephemeral, !PUBLIC.includes(name));
      assert.equal(requests.length, SUCCESS[name]().length);
      assert.equal(lines.length, 1);
      assert.match(lines[0], LINE(name, 'ok'));
    });
  }

  it('leaves a refusal alone when discord.js sends it twice', async () => {
    const { run, lines } = setup({ inVoice: false });
    const seen = await run('stop', { discord: 'resent' });
    assert.match(seen.content, /Join/);
    assert.match(lines[0], LINE('stop', 'refused'));
  });

  it('does not run a command that another process has answered', async () => {
    const { run, requests, lines } = setup();
    await run('play', { ...OPTIONS.play, discord: 'other process' });
    assert.deepEqual(requests, []);
    assert.match(lines[0], /warn Couldn't answer \/play: Error: another process answered it first/);
    assert.match(lines[1], LINE('play', 'unanswered'));
  });

  it('does not run a command Discord has given up on', async () => {
    const { run, requests, lines } = setup();
    await run('skip', { discord: 'expired' });
    assert.deepEqual(requests, []);
    assert.match(lines[0], /Couldn't answer \/skip: Error: Unknown interaction/);
  });

  it('logs the original error before a failure to answer', async () => {
    const { run, lines } = setup({ responses: [json(404, { message: 'No such playlist' })] });
    await run('playlist', { ...OPTIONS.playlist, discord: 'down' });
    assert.equal(lines.length, 4);
    assert.match(lines[0], /warn \/playlist failed: ApiError: HTTP 404: No such playlist/);
    assert.match(lines[1], /warn Couldn't delete a public reply: Error: Discord is down/);
    assert.match(lines[2], /warn Couldn't answer \/playlist: Error: Discord is down/);
    assert.match(lines[3], LINE('playlist', 'unanswered'));
  });

  for (const name of PUBLIC) {
    it(`/${name}: a failure replaces the public message with a private one`, async () => {
      const fail = async (discord) => {
        const { run, lines } = setup({ responses: [json(500, {})] });
        return { ...(await run(name, { ...OPTIONS[name], discord })), lines };
      };
      const normal = await fail();
      assert.equal(normal.ephemeral, true);
      assert.match(normal.content, /isn't responding/);

      // Deleting was sent twice: it is gone, so the private message still goes out.
      const gone = await fail('already deleted');
      assert.deepEqual([gone.ephemeral, gone.content], [true, normal.content]);

      // The acknowledgement was sent twice.
      const resent = await fail('resent');
      assert.deepEqual([resent.ephemeral, resent.content], [true, normal.content]);

      // It can't be deleted: the error takes its place, in public.
      const stuck = await fail('delete fails');
      assert.deepEqual([stuck.ephemeral, stuck.content], [false, normal.content]);
      assert.match(stuck.lines[1], /warn Couldn't delete a public reply: Error: Missing Access/);
      assert.match(stuck.lines[2], LINE(name, 'failed'));
    });
  }

  it('shows names as plain text, without mentions, links or formatting', async () => {
    const nameShown = async (member) => {
      const { run } = setup({ responses: [json(200, state)] });
      const { content } = await run('pause', { member }); // the fake checks allowedMentions
      assert.ok(content.endsWith(': Paused.'), content);
      return content.slice(0, -': Paused.'.length);
    };
    assert.equal(await nameShown({ displayName: 'Zoë 🎵 K' }), 'Zoë 🎵 K');
    assert.equal(await nameShown({ displayName: '<@123> @everyone' }), '\\<\\@123\\> \\@everyone');
    assert.equal(
      await nameShown({ displayName: '# [x](https://e.t)' }),
      '\\# \\[x\\]\\(https\\:\\/\\/e\\.t\\)',
    );
    assert.equal(await nameShown({ displayName: 'a\nb\u202e**' }), 'a b \\*\\*');
    assert.equal(await nameShown({ displayName: '\u200b' }), 'Someone');
    assert.equal(await nameShown({ nick: 'Nick' }), 'Nick'); // server not cached
    assert.equal(await nameShown({ nick: null }), 'sam\\_01');
  });

  it('logs no link, search text or key', async () => {
    const message = `bad ${PLAYLIST}&si=private ${KEY}`;
    const { run, lines } = setup({
      responses: [json(400, { message }), ...SUCCESS.playlist(), ...SUCCESS.play()],
    });
    await run('playlist', OPTIONS.playlist);
    await run('playlist', OPTIONS.playlist);
    await run('play', OPTIONS.play);
    const logged = lines.join('');
    assert.match(logged, /HTTP 400: bad https:\/\/www\.youtube\.com\/playlist /);
    for (const secret of ['list=', 'private', KEY, 'a song']) assert.ok(!logged.includes(secret));
  });

  it('logs how long a command took', async () => {
    const { run, lines, clock } = setup({
      responses: [
        () => {
          clock.t += 1234;
          return json(200, state);
        },
      ],
    });
    await run('pause');
    assert.match(lines[0], /\/pause by user \d+: ok, 1234 ms/);
  });
});
