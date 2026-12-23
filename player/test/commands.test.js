import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MessageFlags } from 'discord.js';
import { createControlApi } from '../src/api.js';
import {
  COMMAND_DEFINITIONS,
  LISTING_TTL_MS,
  RATE_WINDOW_MS,
  createCommandHandler,
  registerCommands,
} from '../src/commands.js';
import { createLogger } from '../src/log.js';

const KEY = `ed_89abcdef_${'C'.repeat(43)}`;
const GUILD = '123456789012345678';
const VOICE = '223456789012345678';
const TEXT = '323456789012345678';
const USER = '423456789012345678';
const LOOKUPS = ['queue', 'nowplaying'];
const NEED_VOICE = ['play', 'playlist', 'skip', 'pause', 'resume', 'remove', 'clear', 'stop'];
const NAMES = [...LOOKUPS, ...NEED_VOICE];

const song = (id, title = `Title ${id}`) => ({ id, title });
const state = { version: 2, current: null, isPaused: false, queueLength: 0, next: [] };
const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers });

/** The real handler and API client, with a fake EchoDeck, player and Discord around them. */
function setup({ responses = [], current = song('cur'), inVoice = true, config = {} } = {}) {
  const requests = [];
  const adopted = [];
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
    return next;
  };
  const handle = createCommandHandler({
    control: createControlApi({ baseUrl: 'https://e.test', controlKey: KEY, fetchImpl, now }),
    player: {
      current,
      adopt: async (s, options) => adopted.push(options ? [s, options] : s),
    },
    voiceChannelOf: () => (inVoice ? VOICE : undefined),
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

  /** Runs a command; returns what the user ends up seeing. */
  async function run(
    commandName,
    { user = USER, guildId = GUILD, channelId = TEXT, ...opts } = {},
  ) {
    const seen = { deferred: false, content: null, ephemeral: null };
    const isEphemeral = (options) => options?.flags === MessageFlags.Ephemeral;
    const show = (options, ephemeral) => {
      assert.deepEqual(options.allowedMentions, { parse: [] });
      Object.assign(seen, { content: options.content, ephemeral });
    };
    await handle({
      isChatInputCommand: () => true,
      commandName,
      guildId,
      channelId,
      user: { id: user },
      options: { getString: (name) => opts[name], getInteger: (name) => opts[name] },
      reply: async (options) => show(options, isEphemeral(options)),
      deferReply: async (options) => {
        seen.requestsBefore = requests.length;
        Object.assign(seen, { deferred: true, ephemeral: isEphemeral(options) });
      },
      editReply: async (options) => show(options, seen.ephemeral),
      deleteReply: async () => Object.assign(seen, { ephemeral: null }),
      followUp: async (options) => show(options, isEphemeral(options)),
    });
    const { requestsBefore, ...result } = seen;
    if (requestsBefore !== undefined) deferredAfter.push(requestsBefore);
    return result;
  }
  return { deferredAfter, run, handle, requests, adopted, lines, clock };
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
    assert.equal((await run('pause')).content, 'Paused.');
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
      assert.equal((await run('pause')).content, 'Paused.');
      clock.t += 1000;
    }
    const sixth = await run('pause');
    assert.match(sixth.content, /too fast/);
    assert.equal(sixth.ephemeral, true);
    assert.equal(requests.length, 5);

    assert.equal((await run('pause', { user: '1' })).content, 'Paused.'); // someone else
    clock.t += RATE_WINDOW_MS - 5000; // the first one has left the window
    assert.equal((await run('pause')).content, 'Paused.');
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
      content: 'Added `New` to the queue.',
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
    assert.equal((await run('skip')).content, 'Skipped `Title cur`.');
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
    ['pause', 'Paused.'],
    ['resume', 'Resumed.'],
  ]) {
    it(`/${name} sets the playback state`, async () => {
      const { run, requests, adopted } = setup({ responses: [json(200, state)] });
      assert.equal((await run(name)).content, reply);
      assert.equal(requests[0].call, 'POST /playback');
      assert.deepEqual(requests[0].body, { action: name });
      assert.deepEqual(adopted, [state]);
    });
  }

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
        'Added 5 songs from the playlist.\n`T1`, `T2`, `T3` and 2 more',
      );
      assert.equal(await reply(answer(1)), 'Added 1 song from the playlist.\n`T1`');
    });

    it('says why songs were skipped', async () => {
      const skipped = { blocked: 1, duplicate: 2, unresolved: 3, queueFull: 4 };
      assert.equal(
        await reply(answer(2, skipped, { totalFound: 42 })),
        "Added 2 songs from the playlist.\nSkipped 40: 1 blocked, 2 already queued, 3 not found, 4 didn't fit in the queue, 30 over the limit for one playlist.\n`T1`, `T2`",
      );
      assert.equal(
        await reply(answer(0, { duplicate: 2 })),
        'No songs were added.\nSkipped 2: 2 already queued.',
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
      content: 'Removed 4 songs from the queue. The current song keeps playing.',
      ephemeral: false,
    });
    assert.equal(requests[0].call, 'DELETE /queue');
    assert.deepEqual(adopted, []); // playback isn't touched
  });

  it('/clear with nothing playing, or nothing waiting', async () => {
    const responses = [json(200, { removed: 1 }), json(200, { removed: 0 })];
    const { run } = setup({ responses, current: null });
    assert.equal((await run('clear')).content, 'Removed 1 song from the queue.');
    assert.equal((await run('clear')).content, 'The queue is already empty.');
  });

  it('/stop hands the new state to the player, to act on at once and leave', async () => {
    const stopped = { ...state, removed: 3 };
    const { run, requests, adopted } = setup({ responses: [json(200, stopped)] });
    assert.deepEqual(await run('stop'), {
      deferred: true,
      content: 'Stopped the music and emptied the queue.',
      ephemeral: false,
    });
    assert.equal(requests[0].call, 'POST /stop');
    assert.deepEqual(requests[0].body, {});
    assert.deepEqual(adopted, [[stopped, { leaveIfIdle: true }]]);
  });

  it('cleans titles before showing them', async () => {
    const title = `\`@everyone\`\n[x](https://evil.test)\u202e${'🎵'.repeat(100)}`;
    const { run } = setup({ responses: [json(201, { stream: song('n', title) })] });
    const { content } = await run('play', { query: 'x' });
    const shown = /^Added `([^`\n\u202e]*)` to the queue\.$/.exec(content)?.[1];
    assert.ok(shown?.startsWith("'@everyone' [x](https://evil.test) 🎵"), content);
    assert.equal([...shown].length, 80);
    assert.ok(shown.isWellFormed());
  });

  it('does nothing when Discord does not accept the deferral', async () => {
    const { handle, requests, lines } = setup();
    await handle({
      isChatInputCommand: () => true,
      commandName: 'skip',
      guildId: GUILD,
      channelId: TEXT,
      user: { id: USER },
      deferReply: async () => {
        throw new Error('Unknown interaction');
      },
    });
    assert.deepEqual(requests, []);
    assert.match(lines[0], /Couldn't answer a command: Error: Unknown interaction/);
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
    assert.equal((await run('pause')).content, 'Paused.');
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
