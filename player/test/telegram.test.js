import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createControlApi } from '../src/api.js';
import { createLogger } from '../src/log.js';
import { MENU, createTelegramApi, startTelegram } from '../src/telegram.js';

const TOKEN = `123456789:${'T'.repeat(35)}`;
const KEY = `ed_89abcdef_${'C'.repeat(43)}`;
const USER = 4242;
const PLAYLIST = 'https://www.youtube.com/playlist?list=PL1';

const song = (id, title = `Title ${id}`) => ({ id, title });
const state = { version: 2, current: null, isPaused: false, queueLength: 0, next: [] };
const json = (status, body) => new Response(JSON.stringify(body), { status });
const refusal = (status, description, parameters) =>
  json(status, { ok: false, error_code: status, description, parameters });
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(condition, what) {
  for (let i = 0; i < 2000; i += 1) {
    if (condition()) return;
    await tick();
  }
  assert.fail(`never happened: ${what}`);
}

/** The real bot and API clients, with a fake Telegram, EchoDeck, player and clock. */
function setup(t, { echodeck = [], current = song('cur'), config = {}, backlog = [] } = {}) {
  const clock = { t: 1_000_000 };
  const now = () => clock.t;
  const sleeps = [];
  const sleep = async (ms, signal) => {
    sleeps.push(ms);
    clock.t += ms;
    await tick();
    signal?.throwIfAborted();
  };

  const updates = [...backlog];
  const calls = []; // every Telegram request: { method, params }
  const failures = {}; // method -> what its next requests get instead, in order
  const fail = (method, ...answers) => (failures[method] = answers);
  const telegram = async (url, { body, signal, redirect }) => {
    const prefix = `https://api.telegram.org/bot${TOKEN}/`;
    assert.ok(url.startsWith(prefix));
    assert.equal(redirect, 'manual');
    const method = url.slice(prefix.length);
    const params = JSON.parse(body);
    calls.push({ method, params });
    const failure = failures[method]?.shift();
    if (failure instanceof Error) throw failure;
    if (failure) return failure;
    if (method !== 'getUpdates') return json(200, { ok: true, result: true });

    const waiting = () =>
      params.offset === -1
        ? updates.slice(-1)
        : updates.filter(({ update_id: id }) => id >= params.offset);
    while (params.timeout > 0 && !waiting().length) {
      signal.throwIfAborted();
      await tick();
    }
    return json(200, { ok: true, result: waiting() });
  };

  const requests = [];
  const answerEchoDeck = async (url, { method = 'GET', body }) => {
    const path = url.replace('https://e.test/api/agent/v1', '');
    requests.push({ call: `${method} ${path}`, body: body && JSON.parse(body) });
    const next = echodeck.shift();
    if (!next) throw new Error('unexpected request');
    if (next instanceof Error) throw next;
    return next;
  };

  const lines = [];
  const adopted = [];
  const played = [];
  const noticed = [];
  const stop = new AbortController();
  t.after(() => stop.abort());
  const options = {
    control: createControlApi({
      baseUrl: 'https://e.test',
      controlKey: KEY,
      fetchImpl: answerEchoDeck,
      now,
    }),
    player: {
      current,
      activity: async () => played.push('activity'),
      onActivity: () => noticed.push(clock.t),
      adopt: async (...args) => adopted.push(args),
    },
    status: async () => ({
      room: { title: 'Title cur', isPaused: true, shuffle: true, queueLength: 2, upToDate: true },
      voice: { channelName: 'Music *VIP*', connected: false, humans: 1 },
      uptimeSeconds: 42,
    }),
    config: { telegramToken: TOKEN, telegramUserId: USER, commandRateLimit: 5, ...config },
    // It isn't told any secrets, so only the patterns can catch a token.
    log: createLogger({ write: (line) => lines.push(line) }),
    signal: stop.signal,
    fetchImpl: telegram,
    sleep,
    now,
  };

  const called = (method) => calls.filter((call) => call.method === method);
  const replies = () => called('sendMessage').map(({ params }) => params.text);
  const start = () => startTelegram(options);
  /** Waits until it has skipped old messages and listens for new ones. */
  const listening = () =>
    until(() => called('getUpdates').some(({ params }) => params.timeout > 0), 'listening');
  let nextId = 100;
  /** Delivers an update; `message` replaces parts of a valid private message. */
  function deliver(text, message = {}, kind = 'message') {
    const from = { id: USER, is_bot: false };
    const chat = { id: USER, type: 'private' };
    updates.push({ update_id: (nextId += 1), [kind]: { from, chat, text, ...message } });
  }
  /** Sends text as the allowed user and returns the reply. */
  async function ask(text) {
    const before = replies().length;
    deliver(text);
    await until(() => replies().length > before, `a reply to ${text}`);
    return replies().at(-1);
  }
  return {
    ...{ adopted, ask, called, calls, clock, deliver, fail, lines, listening, noticed, played },
    ...{ replies, requests, sleeps, start, stop, options },
  };
}
/** Starts the bot without waiting for it to end. */
async function started(t, options) {
  const env = setup(t, options);
  void env.start();
  await env.listening();
  return env;
}

describe('Telegram: who may use it', () => {
  it('ignores everything but private messages from the one user, silently', async (t) => {
    const env = await started(t);
    const stranger = { id: 999, is_bot: false };
    env.deliver('/stop', { from: stranger, chat: { id: 999, type: 'private' } });
    env.deliver('/stop', { from: stranger });
    env.deliver('/stop', { chat: { id: 999, type: 'private' } });
    env.deliver('/stop', { from: { id: String(USER) } });
    env.deliver('/stop', { from: undefined });
    for (const type of ['group', 'supergroup', 'channel']) {
      env.deliver('/stop', { chat: { id: -100, type } });
      env.deliver('/stop', { chat: { id: USER, type } });
    }
    for (const kind of ['edited_message', 'channel_post', 'business_message', 'callback_query']) {
      env.deliver('/stop', {}, kind);
    }
    env.deliver(undefined, { sticker: {} });
    const lines = env.lines.length;

    assert.match(await env.ask('/help'), /^Commands:/); // it got past them all
    assert.equal(env.replies().length, 1);
    assert.deepEqual(env.requests, []);
    await until(() => env.lines.length > lines, 'the log line of /help');
    assert.equal(env.lines.length, lines + 1);
  });

  it('answers only the chat it came from, and asks only for messages', async (t) => {
    const env = await started(t);
    await env.ask('/status');
    assert.equal(env.called('sendMessage')[0].params.chat_id, USER);
    for (const { params } of env.called('getUpdates')) {
      assert.deepEqual(params.allowed_updates, ['message']);
    }
  });

  it('skips what was sent while it was off', async (t) => {
    const message = { from: { id: USER }, chat: { id: USER, type: 'private' }, text: '/stop' };
    const backlog = [
      { update_id: 7, message },
      { update_id: 8, message },
    ];
    const env = await started(t, { backlog });
    await env.ask('/help');
    assert.deepEqual(env.requests, []);
    const polls = env.called('getUpdates').map(({ params }) => [params.offset, params.timeout]);
    assert.deepEqual(polls.slice(0, 2), [
      [-1, 0],
      [9, 30],
    ]);
  });
});

describe('Telegram: setup', () => {
  it('does nothing when it is not set', async (t) => {
    const env = setup(t, { config: { telegramToken: null, telegramUserId: null } });
    await env.start();
    assert.deepEqual([env.calls, env.lines], [[], []]);
  });

  it('stays off and says what is missing', async (t) => {
    for (const [config, control, missing] of [
      [{ telegramToken: null }, {}, 'TELEGRAM_BOT_TOKEN'],
      [{ telegramUserId: null }, {}, 'TELEGRAM_ALLOWED_USER_ID'],
      [{}, null, 'ECHODECK_CONTROL_KEY'],
    ]) {
      const env = setup(t, { config });
      await startTelegram({ ...env.options, control });
      assert.deepEqual(env.calls, []);
      assert.equal(env.lines.length, 1);
      assert.match(env.lines[0], new RegExp(`warn Telegram control is off: set ${missing} too`));
    }
  });

  it('sets a menu Telegram accepts, and works without it', async (t) => {
    for (const { command, description } of MENU) {
      assert.match(command, /^[a-z0-9_]{1,32}$/);
      assert.ok(description.length >= 1 && description.length <= 256);
    }
    const env = setup(t);
    env.fail('setMyCommands', refusal(400, 'Bad Request: nope'));
    void env.start();
    await env.listening();
    assert.match(await env.ask('/help'), /^Commands:/);
    assert.deepEqual(env.called('setMyCommands')[0].params, { commands: MENU });
    const warnings = env.lines.filter((line) => line.includes(' warn '));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Couldn't set the Telegram command menu: .*HTTP 400: Bad Request/);
  });

  it('stops when told to', async (t) => {
    const env = setup(t);
    const running = env.start();
    await env.listening();
    env.stop.abort();
    await running;
    assert.ok(!env.lines.some((line) => line.includes(' warn ')));
  });
});

describe('Telegram: commands', () => {
  const playlistResult = {
    added: 2,
    skipped: { blocked: 0, duplicate: 1, unresolved: 0, queueFull: 0 },
    totalFound: 3,
    titles: ['T1', 'T2'],
  };
  const noContent = () => new Response(null, { status: 204 });
  // text, what EchoDeck answers, the requests it should get, the reply
  const cases = [
    [
      '/play  never gonna  give ',
      [json(201, { stream: song('n', 'New') })],
      [['POST /queue', { query: 'never gonna  give' }]],
      'Added "New" to the queue.',
    ],
    [
      `/playlist ${PLAYLIST}`,
      [json(201, playlistResult)],
      [['POST /queue/playlist', { url: PLAYLIST }]],
      'Added 2 songs from the playlist.\nSkipped 1: 1 already queued.\n"T1", "T2"',
    ],
    [
      '/queue',
      [json(200, { queue: [song('a'), song('b')] })],
      [['GET /queue']],
      '2 songs in the queue:\n1. "Title a"\n2. "Title b"',
    ],
    ...['/now', '/nowplaying'].map((text) => [
      text,
      [json(200, { nowPlaying: { ...song('a'), isPaused: false } })],
      [['GET /now-playing']],
      'Now playing: "Title a"',
    ]),
    [
      '/skip',
      [json(200, state)],
      [['POST /skip', { fromStreamId: 'cur' }]],
      'Skipped "Title cur".',
    ],
    ['/pause', [json(200, state)], [['POST /playback', { action: 'pause' }]], 'Paused.'],
    ['/resume', [json(200, state)], [['POST /playback', { action: 'resume' }]], 'Resumed.'],
    ...[
      ['/shuffle', {}, true],
      ['/shuffle ON', { enabled: true }, true],
      ['/shuffle off', { enabled: false }, false],
    ].map(([text, body, shuffle]) => [
      text,
      [json(200, { shuffle })],
      [['POST /shuffle', body]],
      `Shuffle ${shuffle ? 'on' : 'off'}.`,
    ]),
    ['/shuffle constructor', [], [], 'Use it like this: /shuffle [on|off]'],
    [
      '/remove 2',
      [json(200, { queue: [song('a'), song('b')] }), noContent()],
      [['GET /queue'], ['DELETE /queue/b']],
      'Removed "Title b".',
    ],
    [
      '/clear',
      [json(200, { removed: 4 })],
      [['DELETE /queue']],
      'Removed 4 songs from the queue. The current song keeps playing.',
    ],
    ['/stop', [json(200, state)], [['POST /stop', {}]], 'Stopped the music and emptied the queue.'],
    [
      '/status',
      [],
      [],
      'Paused: "Title cur"\nQueue: 2 songs\nShuffle: on\nVoice channel: I\'m not in Music *VIP*, with 1 person there\nUptime: 42s',
    ],
    ['/PAUSE@EchoBot', [json(200, state)], [['POST /playback', { action: 'pause' }]], 'Paused.'],
  ];
  for (const [text, echodeck, requests, reply] of cases) {
    it(text, async (t) => {
      const env = await started(t, { echodeck });
      assert.equal(await env.ask(text), reply);
      assert.deepEqual(
        env.requests.map(({ call, body }) => (body ? [call, body] : [call])),
        requests,
      );
      assert.equal(env.replies().length, 1);
    });
  }

  it('tells the player at once', async (t) => {
    const echodeck = [json(200, state), json(200, state), json(201, { stream: song('n') })];
    const env = await started(t, { echodeck });
    await env.ask('/pause');
    await env.ask('/stop');
    await env.ask('/play x');
    assert.deepEqual(env.adopted, [[state], [state, { leaveIfIdle: true }]]);
    assert.deepEqual(env.played, ['activity']);
  });

  it('count as activity for the queue expiry, if known', async (t) => {
    const env = await started(t);
    await env.ask('/help');
    await env.ask('/status');
    await env.ask('hello');
    assert.equal(env.noticed.length, 2);
  });

  it('/remove means the list last shown', async (t) => {
    const env = await started(t, { echodeck: [json(200, { queue: [song('a')] }), noContent()] });
    await env.ask('/queue');
    await env.ask('/remove 1');
    assert.deepEqual(
      env.requests.map(({ call }) => call),
      ['GET /queue', 'DELETE /queue/a'],
    );
  });

  it('/help and /start list every command', async (t) => {
    const env = await started(t);
    const help = await env.ask('/help');
    for (const { command } of MENU) assert.match(help, new RegExp(`^/${command}\\b`, 'm'));
    assert.match(help, /^\/remove <number in \/queue> - Remove a song from the queue$/m);
    assert.equal(await env.ask('/start'), help);
  });

  it('explains wrong use without asking EchoDeck', async (t) => {
    const env = await started(t, { config: { commandRateLimit: 100 } });
    for (const text of ['/play', `/play ${'x'.repeat(501)}`]) {
      assert.equal(await env.ask(text), 'Use it like this: /play <song link or search words>');
    }
    assert.match(await env.ask('/playlist'), /\/playlist <playlist link>/);
    for (const text of ['/remove', '/remove 0', '/remove -1', '/remove 1.5', '/remove two']) {
      assert.match(await env.ask(text), /\/remove <number in \/queue>/);
    }
    for (const text of ['/nope', 'hello', '/', '/constructor', '/__proto__']) {
      assert.equal(await env.ask(text), "I don't know that command. See /help.");
    }
    assert.deepEqual(env.requests, []);
  });

  it('sends plain text with clean, short titles', async (t) => {
    const title = `*b* <i>\n\u202e/stop ${'🎵'.repeat(100)}`;
    const queue = Array.from({ length: 12 }, () => song('a', title));
    const env = await started(t, { echodeck: [json(200, { queue })] });
    const reply = await env.ask('/queue');
    const { params } = env.called('sendMessage')[0];
    assert.deepEqual(Object.keys(params).sort(), ['chat_id', 'link_preview_options', 'text']);
    const shown = /^1\. "(.*)"$/m.exec(reply)[1];
    assert.ok(shown.startsWith('*b* <i>'));
    assert.ok(!reply.includes('\u202e'));
    assert.equal([...shown].length, 80);
    assert.equal(reply.split('\n').length, 11);
    assert.ok(reply.length < 4096);
  });

  it('limits commands in 10 s', async (t) => {
    const env = await started(t);
    for (let i = 0; i < 5; i += 1) assert.match(await env.ask('/help'), /^Commands/);
    assert.match(await env.ask('/stop'), /too fast/);
    assert.deepEqual(env.requests, []);
    env.clock.t += 10_000;
    assert.match(await env.ask('/help'), /^Commands/);
  });

  for (const [text, response, expected] of [
    ['/play x', json(404, { message: 'secret detail' }), "I couldn't find that song."],
    ['/play x', json(400, { message: 'Queue is full (200 songs max).' }), 'Queue is full.'],
    ['/play x', new Error('reset'), "EchoDeck didn't answer. Check /queue before trying again."],
    [`/playlist ${PLAYLIST}`, json(503, {}), /took too long/],
    ['/pause', json(409, {}), 'Nothing is playing.'],
    ['/now', json(500, { message: 'secret detail' }), /isn't responding/],
    ['/stop', json(403, {}), /check its EchoDeck key/],
  ]) {
    it(`${text}: a failure becomes ${expected}`, async (t) => {
      const env = await started(t, { echodeck: [response] });
      const reply = await env.ask(text);
      if (expected instanceof RegExp) assert.match(reply, expected);
      else assert.equal(reply, expected);
      assert.ok(!reply.includes('secret detail'));
      await until(() => env.lines.at(-1).includes(': failed, '), 'the outcome');
    });
  }

  it('/playlist shows typing until EchoDeck answers, and holds nothing else up', async (t) => {
    let finish;
    const pending = new Promise((resolve) => (finish = resolve));
    const env = await started(t, { echodeck: [pending, json(200, state)] });
    env.deliver(`/playlist ${PLAYLIST}`);
    await until(() => env.called('sendChatAction').length >= 3, 'typing');
    assert.deepEqual(env.called('sendChatAction')[0].params, { chat_id: USER, action: 'typing' });
    assert.deepEqual(env.replies(), []);
    assert.equal(await env.ask('/pause'), 'Paused.');

    finish(json(201, playlistResult));
    await until(() => env.replies().length === 2, 'the playlist reply');
    assert.match(env.replies()[1], /^Added 2 songs/);
    await tick();
    const typed = env.called('sendChatAction').length;
    for (let i = 0; i < 20; i += 1) await tick();
    assert.equal(env.called('sendChatAction').length, typed);
  });

  it('/playlist works when typing is refused', async (t) => {
    const env = setup(t, { echodeck: [json(201, playlistResult)] });
    env.fail('sendChatAction', refusal(400, 'no'));
    void env.start();
    await env.listening();
    assert.match(await env.ask(`/playlist ${PLAYLIST}`), /^Added 2 songs/);
  });

  it('answers quick commands in order', async (t) => {
    let finish;
    const pending = new Promise((resolve) => (finish = resolve));
    const env = await started(t, { echodeck: [pending, json(200, state)] });
    env.deliver('/pause');
    env.deliver('/resume');
    await until(() => env.requests.length === 1, 'the first request');
    for (let i = 0; i < 20; i += 1) await tick();
    assert.equal(env.requests.length, 1);
    finish(json(200, state));
    await until(() => env.replies().length === 2, 'both replies');
    assert.deepEqual(env.replies(), ['Paused.', 'Resumed.']);
  });
});

describe('Telegram: trouble', () => {
  const warningsOf = (env) => env.lines.filter((line) => line.includes(' warn '));

  it('backs off up to a minute, logs a long outage once, and recovers', async (t) => {
    const env = setup(t);
    env.fail('getUpdates', ...Array.from({ length: 8 }, () => refusal(502, 'Bad Gateway')));
    void env.start();
    await env.listening();
    assert.match(await env.ask('/help'), /^Commands/);
    assert.deepEqual(
      env.sleeps,
      [1, 2, 4, 8, 16, 32, 60, 60].map((seconds) => seconds * 1000),
    );
    assert.equal(warningsOf(env).length, 1);
    assert.ok(env.lines.some((line) => line.includes('Telegram is answering again')));
  });

  it('waits as long as retry_after says, for every request', async (t) => {
    const env = setup(t);
    env.fail('getUpdates', refusal(429, 'Too Many Requests', { retry_after: 17 }));
    void env.start();
    await env.listening();
    await env.ask('/help');
    assert.deepEqual(env.sleeps, [17_000]);

    // A reply that was refused for this is sent again, once, after the wait.
    env.fail('sendMessage', refusal(429, 'Too Many Requests', { retry_after: 5 }));
    env.deliver('/help');
    await until(() => env.called('sendMessage').length === 3, 'the second try');
    assert.ok(env.sleeps.includes(5000));
  });

  it('keeps polling after odd answers', async (t) => {
    const env = setup(t);
    env.fail(
      'getUpdates',
      new Response('<html>', { status: 200 }),
      json(200, { ok: true, result: {} }),
      json(200, { ok: true, result: [null] }),
      refusal(409, 'Conflict: terminated by other getUpdates request'),
    );
    void env.start();
    await env.listening();
    assert.match(await env.ask('/help'), /^Commands/);
    assert.ok(warningsOf(env).some((line) => line.includes('HTTP 409: Conflict')));
  });

  it('carries on when a reply cannot be sent, without trying again', async (t) => {
    const env = await started(t);
    env.fail('sendMessage', refusal(403, 'Forbidden: bot was blocked by the user'));
    env.deliver('/status');
    await until(() => env.lines.at(-1).includes('unanswered'), 'the outcome');
    assert.equal(env.called('sendMessage').length, 1);
    assert.match(warningsOf(env)[0], /Couldn't answer Telegram \/status: .*HTTP 403: Forbidden/);
    assert.match(await env.ask('/help'), /^Commands/);
  });

  it('never logs the token, even without being told what it is', async (t) => {
    const url = `https://api.telegram.org/bot${TOKEN}/getUpdates`;
    const env = setup(t);
    env.fail(
      'getUpdates',
      Object.assign(new TypeError(`fetch failed: ${url}`), { cause: { code: 'ECONNRESET' } }),
      Object.assign(new TypeError(`Failed to parse URL from ${url}`), { cause: { code: url } }),
      refusal(401, `Unauthorized ${url}`),
    );
    env.fail('setMyCommands', new Error(url));
    env.fail('sendMessage', new Error(url));
    void env.start();
    await env.listening();
    env.deliver('/help');
    await until(() => env.lines.at(-1).includes('unanswered'), 'the outcome');
    const logged = env.lines.join('');
    assert.match(logged, /Telegram unreachable \(ECONNRESET\)/);
    assert.match(logged, /HTTP 401: Unauthorized .*Check TELEGRAM_BOT_TOKEN/);
    assert.ok(!logged.includes(TOKEN.split(':')[1]));
  });

  it('keeps the token out of the errors themselves', async () => {
    const answers = [
      () => Promise.reject(new Error(`bad ${TOKEN}`)),
      async () => refusal(400, `bad ${TOKEN}`),
      async () => new Response(`<a href="/bot${TOKEN}/x">`, { status: 302 }),
    ];
    for (const fetchImpl of answers) {
      const call = createTelegramApi({ token: TOKEN, fetchImpl });
      await assert.rejects(call('getMe'), (err) => {
        assert.equal(err.name, 'TelegramError');
        assert.equal(err.cause, undefined);
        assert.ok(!`${err.stack}${JSON.stringify(err)}`.includes(TOKEN));
        return true;
      });
    }
  });

  it('gives up on a request that takes too long', async () => {
    const fetchImpl = (url, { signal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    const call = createTelegramApi({ token: TOKEN, fetchImpl });
    await assert.rejects(call('getMe', {}, { timeoutMs: 5 }), /Telegram timed out/);
  });

  it('logs neither what was asked nor unknown text', async (t) => {
    const env = await started(t, { echodeck: [json(201, { stream: song('n') })] });
    await env.ask('/play my secret song');
    await env.ask('/secretword');
    await env.ask('secret chat');
    await until(() => env.lines.length === 4, 'the log lines');
    assert.ok(!env.lines.join('').includes('secret'));
    assert.match(env.lines[1], /info Telegram \/play: ok, \d+ ms/);
    assert.match(env.lines[2], /info Telegram message: refused, \d+ ms/);
  });
});
