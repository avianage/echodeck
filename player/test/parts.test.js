import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { createAnnouncer } from '../src/announce.js';
import { createApi } from '../src/api.js';
import { FFMPEG_ARGS, spawnPipeline, ytdlpArgs } from '../src/audio.js';
import { loadConfig, secretsOf } from '../src/config.js';
import { createLogger, redact } from '../src/log.js';
import { label } from '../src/player.js';
import { countHumans, createVoice } from '../src/voice.js';

const KEY = `ed_0123abcd_${'K'.repeat(43)}`;
const TOKEN = `${'M'.repeat(24)}.${'G'.repeat(6)}.${'s'.repeat(38)}`;
const ENV = {
  DISCORD_PLAYER_TOKEN: TOKEN,
  DISCORD_GUILD_ID: '123456789012345678',
  DISCORD_VOICE_CHANNEL_ID: '223456789012345678',
  ECHODECK_PLAYER_KEY: KEY,
};

describe('config', () => {
  it('fills in defaults', () => {
    const config = loadConfig(ENV);
    assert.deepEqual(
      { ...config, discordToken: undefined, playerKey: undefined },
      {
        discordToken: undefined,
        guildId: ENV.DISCORD_GUILD_ID,
        voiceChannelId: ENV.DISCORD_VOICE_CHANNEL_ID,
        baseUrl: 'https://echodeck.avianage.in',
        playerKey: undefined,
        controlKey: null,
        commandChannelId: null,
        allowedUserIds: null,
        commandRateLimit: 5,
        telegramToken: null,
        telegramUserId: null,
        pollIntervalMs: 1500,
        preloadAfterSeconds: 10,
        emptyGraceSeconds: 300,
        idleLeaveSeconds: 300,
        queueExpireHours: 72,
        stateDir: path.resolve(import.meta.dirname, '..', 'state'),
        announceChannelId: null,
        ytdlpPath: 'yt-dlp',
        ffmpegPath: 'ffmpeg',
        cookiesFile: null,
        ytdlpExtraArgs: [],
      },
    );
  });

  for (const name of Object.keys(ENV)) {
    it(`refuses to start without ${name}`, () => {
      assert.throws(() => loadConfig({ ...ENV, [name]: ' ' }), { message: new RegExp(name) });
    });
  }

  const bad = {
    DISCORD_PLAYER_TOKEN: [`Bot ${TOKEN}`, 'a b'],
    DISCORD_GUILD_ID: ['abc', '12'],
    DISCORD_VOICE_CHANNEL_ID: ['https://discord.com/channels/1/2'],
    ECHODECK_PLAYER_KEY: [KEY.slice(0, -1), 'ed_short'],
    ECHODECK_CONTROL_KEY: ['ed_short', `${KEY}x`],
    DISCORD_COMMAND_CHANNEL_ID: ['#music', '12'],
    DISCORD_ALLOWED_USER_IDS: ['alice', ',', '123456789012345678 223456789012345678'],
    TELEGRAM_BOT_TOKEN: ['123456789', `bot123456789:${'T'.repeat(35)}`, TOKEN],
    TELEGRAM_ALLOWED_USER_ID: ['@sam', '0', '-5', '1.5', '1,2', '9'.repeat(17)],
    COMMAND_RATE_LIMIT: ['0', '101', 'many'],
    ECHODECK_BASE_URL: [
      'http://echodeck.test',
      'https://echodeck.test/api',
      'https://u:p@x.test',
      'x',
    ],
    POLL_INTERVAL_MS: ['1499', '0', 'fast', '2500.5', '60001'],
    PRELOAD_AFTER_SECONDS: ['-1', '10s', '3601'],
    QUEUE_EXPIRE_HOURS: ['-1', '1.5', '3d', '8761'],
    IDLE_LEAVE_SECONDS: ['0', '59', '5m', '86401'],
    DISCORD_ANNOUNCE_CHANNEL_ID: ['#music', '12'],
    EMPTY_GRACE_SECONDS: ['-1', '5m'],
    YTDLP_COOKIES_FILE: ['cookies.txt', path.resolve('cookies.txt')],
    YTDLP_EXTRA_ARGS: [
      'youtube:player_client=tv',
      '-x',
      '--',
      '--extractor-args --',
      '--extractor-args -x',
      '--extractor-args youtube:player_client=tv https://example.test/',
      '--extractor-args=youtube:player_client=tv https://example.test/',
      `--password ${TOKEN} stray`,
    ],
  };
  for (const [name, values] of Object.entries(bad)) {
    for (const value of values) {
      it(`rejects ${name}=${JSON.stringify(value)} without echoing secrets`, () => {
        assert.throws(
          () => loadConfig({ ...ENV, [name]: value }),
          (err) =>
            err.message.includes(name) &&
            !err.message.includes(KEY) &&
            !err.message.includes(TOKEN),
        );
      });
    }
  }

  it('reads the command settings, and hides the control key from the log', () => {
    const controlKey = `ed_89abcdef_${'C'.repeat(43)}`;
    const config = loadConfig({
      ...ENV,
      ECHODECK_CONTROL_KEY: controlKey,
      DISCORD_COMMAND_CHANNEL_ID: '323456789012345678',
      DISCORD_ALLOWED_USER_IDS: '423456789012345678, 523456789012345678,',
      COMMAND_RATE_LIMIT: '3',
    });
    assert.equal(config.controlKey, controlKey);
    assert.equal(config.commandChannelId, '323456789012345678');
    assert.deepEqual(config.allowedUserIds, ['423456789012345678', '523456789012345678']);
    assert.equal(config.commandRateLimit, 3);
    assert.ok(secretsOf(config).includes(controlKey));
  });

  it('reads the Telegram settings, and hides the token from the log', () => {
    const token = `123456789:${'T'.repeat(35)}`;
    const env = { ...ENV, TELEGRAM_BOT_TOKEN: token, TELEGRAM_ALLOWED_USER_ID: ' 4242 ' };
    const config = loadConfig(env);
    assert.equal(config.telegramToken, token);
    assert.equal(config.telegramUserId, 4242);
    assert.ok(secretsOf(config).includes(token));
  });

  it('finds STATE_DIR from the player folder, whatever the working folder', () => {
    const elsewhere = path.resolve('..', '..', 'echo-state');
    assert.equal(loadConfig({ ...ENV, STATE_DIR: elsewhere }).stateDir, elsewhere);
    const player = path.resolve(import.meta.dirname, '..');
    assert.equal(loadConfig({ ...ENV, STATE_DIR: 'x' }).stateDir, path.join(player, 'x'));
    assert.equal(loadConfig({ ...ENV, QUEUE_EXPIRE_HOURS: '0' }).queueExpireHours, 0);
  });

  it('accepts the limits and a cookies file elsewhere', () => {
    const elsewhere = path.resolve('..', '..', 'secrets', 'cookies.txt');
    const config = loadConfig({
      ...ENV,
      POLL_INTERVAL_MS: '1500',
      PRELOAD_AFTER_SECONDS: '0',
      EMPTY_GRACE_SECONDS: '0',
      ECHODECK_BASE_URL: 'https://example.test/',
      YTDLP_COOKIES_FILE: elsewhere,
    });
    assert.equal(config.pollIntervalMs, 1500);
    assert.equal(config.preloadAfterSeconds, 0);
    assert.equal(config.emptyGraceSeconds, 0);
    assert.equal(config.baseUrl, 'https://example.test');
    assert.equal(config.cookiesFile, elsewhere);
  });
});

/** Stands in for child_process.spawn, and keeps the children. */
function fakeSpawn() {
  const children = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    Object.assign(child, {
      pid: 1000 + children.length,
      command,
      args,
      options,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      killed: [],
      kill(signal) {
        this.killed.push(signal);
      },
    });
    children.push(child);
    return child;
  };
  return { children, spawnImpl };
}

describe('extra yt-dlp arguments', () => {
  const parse = (value) => loadConfig({ ...ENV, YTDLP_EXTRA_ARGS: value }).ytdlpExtraArgs;

  it('splits options and their values into separate items', () => {
    assert.deepEqual(parse('  '), []);
    assert.deepEqual(parse('--extractor-args youtube:player_client=tv'), [
      '--extractor-args',
      'youtube:player_client=tv',
    ]);
    assert.deepEqual(parse(' --force-ipv4   --extractor-args=youtube:a=b\t--sleep-requests 1 '), [
      '--force-ipv4',
      '--extractor-args=youtube:a=b',
      '--sleep-requests',
      '1',
    ]);
  });

  it('leaves shell syntax as plain text', () => {
    assert.deepEqual(parse('--referer $(id);`id`|x'), ['--referer', '$(id);`id`|x']);
  });
});

describe('redaction', () => {
  it('removes a Telegram token from a link', () => {
    for (const colon of [':', '%3A', '%3a']) {
      const line = `GET https://api.telegram.org/bot123456789${colon}${'T'.repeat(35)}/getMe`;
      assert.equal(redact(line), 'GET https://api.telegram.org/bot[redacted]/getMe');
    }
  });

  it('removes the configured secrets and anything shaped like a key or token', () => {
    const line = `key ${KEY} token ${TOKEN} other ed_99999999_${'z'.repeat(43)} Bearer x`;
    assert.equal(
      redact(line, ['x']),
      'key [redacted] token [redacted] other [redacted] Bearer [redacted]',
    );
  });

  it('applies to every log line', () => {
    const lines = [];
    const log = createLogger({ secrets: [TOKEN, KEY], write: (l) => lines.push(l) });
    log.error(`login failed for ${TOKEN}`);
    log.warn(new Error(`bad ${KEY}`).message);
    assert.ok(lines.every((l) => !l.includes(TOKEN) && !l.includes(KEY)));
    assert.match(lines[0], /^\S+ error login failed for \[redacted\]\n$/);
  });

  it('cleans titles for the log', () => {
    assert.equal(label({ id: 's1', title: 'a\nINFO fake\u202e line' }), '"a INFO fake  line" (s1)');
  });
});

describe('api', () => {
  function fakeFetch(responses) {
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url, init });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    };
    return { requests, api: createApi({ baseUrl: 'https://e.test', playerKey: KEY, fetchImpl }) };
  }
  const json = (status, body, headers = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  const state = { version: 3, current: null, isPaused: false, queueLength: 0, next: [] };

  it('polls with sinceVersion and the key, never following redirects', async () => {
    const { api, requests } = fakeFetch([
      json(200, state),
      json(200, { version: 3, unchanged: true }),
    ]);
    assert.deepEqual(await api.getState(null), state);
    assert.deepEqual(await api.getState(3), { version: 3, unchanged: true });
    assert.equal(requests[0].url, 'https://e.test/api/agent/v1/player-state');
    assert.equal(requests[1].url, 'https://e.test/api/agent/v1/player-state?sinceVersion=3');
    assert.equal(requests[0].init.headers.authorization, `Bearer ${KEY}`);
    assert.equal(requests[0].init.redirect, 'manual');
    assert.ok(requests[0].init.signal);
  });

  it('reports a finished track', async () => {
    const { api, requests } = fakeFetch([json(200, state)]);
    await api.advance('s1');
    assert.equal(requests[0].url, 'https://e.test/api/agent/v1/player/advance');
    assert.equal(requests[0].init.method, 'POST');
    assert.equal(requests[0].init.body, '{"finishedStreamId":"s1"}');
  });

  it('reads Retry-After from a 429', async () => {
    const { api } = fakeFetch([
      json(429, { message: 'Too many requests' }, { 'retry-after': '17' }),
    ]);
    await assert.rejects(api.getState(1), { status: 429, retryAfterMs: 17000 });
  });

  it('turns failures into short errors without the key', async () => {
    const { api } = fakeFetch([
      json(401, { message: `Invalid key ${KEY}` }),
      new Response('<html>', { status: 502 }),
      new Response(null, { status: 302, headers: { location: 'https://evil.test' } }),
      json(200, { version: 1, current: { id: 1 } }),
      json(200, { version: 9, unchanged: true }),
      Object.assign(new Error('x'), { name: 'TimeoutError' }),
      new TypeError(`fetch failed ${KEY}`),
    ]);
    const messages = [];
    for (let i = 0; i < 7; i += 1) {
      await assert.rejects(api.getState(1), (err) => messages.push(err.message) && true);
    }
    assert.deepEqual(messages, [
      'HTTP 401: Invalid key [redacted]',
      'HTTP 502',
      'HTTP 302',
      'EchoDeck sent an unexpected player state',
      'EchoDeck sent an unexpected player state',
      'EchoDeck timed out',
      'EchoDeck unreachable',
    ]);
  });
});

describe('audio', () => {
  it('builds yt-dlp arguments from a checked id', () => {
    const args = ytdlpArgs('dQw4w9WgXcQ', '/srv/echo/cookies.txt');
    assert.deepEqual(args.slice(-4), [
      '--cookies',
      '/srv/echo/cookies.txt',
      '--',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]);
    assert.ok(!args.includes('--no-check-certificate'));
    assert.equal(args[args.indexOf('--format') + 1], 'bestaudio[audio_channels<=2]/bestaudio');
    assert.ok(!ytdlpArgs('dQw4w9WgXcQ').includes('--cookies'));
    for (const id of ['', 'short', '--exec=rm', 'a/b?c=d&e=f', 'dQw4w9WgXcQ1', 'dQw4w9WgXc\n']) {
      assert.throws(() => ytdlpArgs(id), /Not a YouTube video id/);
    }
    assert.deepEqual(FFMPEG_ARGS.slice(-2), ['ogg', 'pipe:1']);
  });

  it('adds extra arguments after its own and before the URL', () => {
    const extra = ['--extractor-args', 'youtube:player_client=tv'];
    assert.deepEqual(ytdlpArgs('dQw4w9WgXcQ', '/srv/echo/cookies.txt', extra).slice(-6), [
      '--cookies',
      '/srv/echo/cookies.txt',
      ...extra,
      '--',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]);
  });

  const start = (spawnImpl) =>
    spawnPipeline({
      videoId: 'dQw4w9WgXcQ',
      ytdlpPath: 'yt',
      ffmpegPath: 'ff',
      cookiesFile: null,
      extraArgs: ['--extractor-args', 'youtube:player_client=tv'],
      spawnImpl,
    });

  it('spawns without a shell', () => {
    const { children, spawnImpl } = fakeSpawn();
    start(spawnImpl);
    assert.deepEqual(
      children.map((c) => c.command),
      ['yt', 'ff'],
    );
    assert.ok(children.every((c) => !c.options.shell));
    assert.deepEqual(children[0].args.slice(-4, -2), [
      '--extractor-args',
      'youtube:player_client=tv',
    ]);
  });

  it('fails, and kills ffmpeg, when yt-dlp fails', async () => {
    const { children, spawnImpl } = fakeSpawn();
    const pipeline = start(spawnImpl);
    const reasons = [];
    pipeline.onFailure((r) => reasons.push(r));
    const [ytdlp, ffmpeg] = children;
    ytdlp.stderr.write('WARNING: old version\nERROR: Video unavailable\nmore noise\n');
    await new Promise((r) => setImmediate(r));
    ytdlp.emit('close', 1);
    ffmpeg.emit('close', null);
    await pipeline.exited(1000);
    assert.equal(pipeline.failed(), 'yt-dlp exited with 1: ERROR: Video unavailable');
    assert.deepEqual(reasons, [pipeline.failed()]);
    assert.deepEqual(ffmpeg.killed, ['SIGKILL']);
  });

  it('fails when a program is missing', async () => {
    const { children, spawnImpl } = fakeSpawn();
    const pipeline = start(spawnImpl);
    const [ytdlp, ffmpeg] = children;
    ffmpeg.pid = undefined; // as Node leaves it when the spawn fails
    ffmpeg.emit('error', Object.assign(new Error('spawn ff ENOENT'), { code: 'ENOENT' }));
    assert.equal(pipeline.failed(), 'ffmpeg not found (ENOENT); check FFMPEG_PATH');
    pipeline.kill();
    assert.deepEqual(ffmpeg.killed, []); // never started, so never killed
    assert.ok(ytdlp.killed.length > 0);
  });

  it('is not a failure when stopped on purpose, or when both exit cleanly', async () => {
    const stopped = fakeSpawn();
    const pipeline = start(stopped.spawnImpl);
    pipeline.kill();
    for (const child of stopped.children) child.emit('close', null);
    assert.equal(pipeline.failed(), null);

    const clean = fakeSpawn();
    const finished = start(clean.spawnImpl);
    for (const child of clean.children) child.emit('close', 0);
    await finished.exited(1000);
    assert.equal(finished.failed(), null);
  });
});

describe('voice', () => {
  const missing = path.resolve('no-such-program');
  const present = process.execPath; // any program that exists
  const cases = [
    ['yt-dlp', missing, present, 'yt-dlp not found (ENOENT); check YTDLP_PATH'],
    ['ffmpeg', present, missing, 'ffmpeg not found (ENOENT); check FFMPEG_PATH'],
    ['yt-dlp and ffmpeg', missing, missing, 'yt-dlp not found (ENOENT); check YTDLP_PATH'],
  ];
  for (const [name, ytdlpPath, ffmpegPath, reason] of cases) {
    it(`fails the track and logs why when ${name} is missing`, { timeout: 10_000 }, async () => {
      const warnings = [];
      const voice = createVoice({
        config: { ytdlpPath, ffmpegPath, cookiesFile: null, ytdlpExtraArgs: [] },
        log: { info() {}, warn: (line) => warnings.push(line), error() {} },
      });
      const outcome = await new Promise((resolve) => {
        voice.play(
          { id: 'a', extractedId: 'dQw4w9WgXcQ', title: 'A' },
          { onStart() {}, onEnd: resolve },
        );
      });
      assert.ok(Math.abs(Date.now() - outcome.endedAt) < 5000);
      delete outcome.endedAt;
      assert.deepEqual(outcome, { failed: true, reason });
      assert.deepEqual(warnings, [`"A" (a) failed: ${reason}`]);
    });
  }
});

describe('preloading', () => {
  const song = (id) => ({ id, extractedId: id.padEnd(11, '_'), title: id });
  const handlers = { onStart() {}, onEnd() {} };
  function make() {
    const { children, spawnImpl } = fakeSpawn();
    const warnings = [];
    const voice = createVoice({
      config: { ytdlpPath: 'yt', ffmpegPath: 'ff', cookiesFile: null, ytdlpExtraArgs: [] },
      log: { info() {}, warn: (line) => warnings.push(line), error() {} },
      spawnImpl,
    });
    /** The songs that yt-dlp was started for, with "x" added once killed. */
    const pipelines = () =>
      children
        .filter((c) => c.command === 'yt')
        .map((c) => c.args.at(-1).slice(-11, -10) + (c.killed.length ? 'x' : ''));
    const killedInPairs = () =>
      children.every((c, i) => c.killed.length > 0 === children[i ^ 1].killed.length > 0);
    return { voice, children, warnings, pipelines, killedInPairs };
  }

  it('starts a song once, and playing it uses that', () => {
    const { voice, pipelines } = make();
    voice.preload(song('b'));
    voice.preload(song('b'));
    voice.play(song('b'), handlers);
    assert.deepEqual(pipelines(), ['b']);
    voice.preload(null); // the song that plays isn't a preload any more
    assert.deepEqual(pipelines(), ['b']);
    voice.stop();
    assert.deepEqual(pipelines(), ['bx']);
  });

  it('kills both programs when another song is preloaded or played, or none, or on leaving', async () => {
    const { voice, pipelines, killedInPairs } = make();
    voice.preload(song('b'));
    voice.preload(song('c'));
    assert.deepEqual(pipelines(), ['bx', 'c']);
    voice.play(song('d'), handlers);
    assert.deepEqual(pipelines(), ['bx', 'cx', 'd']);
    voice.preload(song('e'));
    voice.preload(null);
    voice.preload(song('f'));
    await voice.leave();
    assert.deepEqual(pipelines(), ['bx', 'cx', 'd', 'ex', 'fx']);
    voice.stop();
    assert.ok(killedInPairs());
  });

  it('holds a limited amount, without anyone listening', async () => {
    const { voice, children } = make();
    voice.preload(song('b'));
    const { stdout } = children[1];
    const chunk = Buffer.alloc(1024 * 1024);
    let sent = 0;
    while (sent < 50 && stdout.write(chunk)) {
      sent += 1;
      await new Promise((resolve) => setImmediate(resolve));
    }
    // PassThrough's own buffer is small, so write() says "wait" at once: use drain instead.
    for (; sent < 50; sent += 1) {
      const drained = new Promise((resolve) => stdout.once('drain', () => resolve(true)));
      stdout.write(chunk);
      const waited = new Promise((resolve) => setTimeout(resolve, 50, false));
      if (!(await Promise.race([drained, waited]))) break;
    }
    assert.ok(sent >= 7 && sent <= 10, `took ${sent} MB`);
    voice.preload(null);
  });

  it('starts over when the preload failed before the song was due', async () => {
    const { voice, children, warnings, pipelines } = make();
    voice.preload(song('b'));
    children[0].emit('close', 1);
    assert.match(warnings[0], /^Couldn't preload "b" \(b\): yt-dlp exited with 1/);
    voice.play(song('b'), handlers);
    assert.deepEqual(pipelines(), ['bx', 'b']);
    voice.stop();
  });
});

describe('announcements', () => {
  function make(channel, announceChannelId = null) {
    const fetched = [];
    const channels = {
      fetch: async (id) => {
        fetched.push(id);
        return channel;
      },
    };
    const config = { announceChannelId, voiceChannelId: 'vc' };
    return { fetched, announce: createAnnouncer({ guild: { channels }, config }) };
  }

  it('go to the set channel, or the voice channel, and ping nobody', async () => {
    const sent = [];
    const channel = { isSendable: () => true, send: async (message) => sent.push(message) };
    for (const [id, expected] of [
      ['text', 'text'],
      [null, 'vc'],
    ]) {
      const { announce, fetched } = make(channel, id);
      await announce('Bye @everyone');
      assert.deepEqual(fetched, [expected]);
    }
    const message = { content: 'Bye @everyone', allowedMentions: { parse: [] } };
    assert.deepEqual(sent, [message, message]);
  });

  it('reject when the channel is gone or takes no messages', async () => {
    await assert.rejects(make(null).announce('x'), /does not take messages/);
    await assert.rejects(make({ isSendable: () => false }).announce('x'), /does not take messages/);
  });
});

describe('countHumans', () => {
  const member = (bot) => ({ user: { bot } });
  const voiceStates = [
    { id: 'me', channelId: 'vc', member: member(true) },
    { id: 'alice', channelId: 'vc', member: member(false) },
    { id: 'hermes', channelId: 'vc', member: member(true) },
    { id: 'bob', channelId: 'other', member: member(false) },
    { id: 'carol', channelId: 'vc', member: null },
    { id: 'gone', channelId: 'vc', member: null },
  ];
  it('counts people in the channel, looking up members it does not know', async () => {
    const fetched = [];
    const humans = await countHumans({
      voiceStates,
      channelId: 'vc',
      selfId: 'me',
      fetchMember: async (id) => {
        fetched.push(id);
        if (id === 'gone') throw new Error('Unknown Member');
        return member(false);
      },
    });
    assert.equal(humans, 2);
    assert.deepEqual(fetched, ['carol', 'gone']);
  });
});
