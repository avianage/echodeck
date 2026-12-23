import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkPrograms } from '../src/programs.js';

const MISSING = path.resolve('no-such-program');
const PATHS = { ytdlpPath: 'yt', ffmpegPath: 'ff' };

/** Runs a real Node script in place of each program, keeping the options under test. */
function standIn(scripts) {
  const calls = [];
  const execFileImpl = (file, args, options, done) => {
    calls.push({ file, args, options });
    return execFile(process.execPath, ['-e', scripts[file] ?? ''], options, done);
  };
  return { calls, execFileImpl };
}

describe('startup check', { timeout: 30_000 }, () => {
  it('asks both programs for their version, without a shell, for up to 10 s', async () => {
    const { calls, execFileImpl } = standIn({});
    assert.deepEqual(await checkPrograms(PATHS, { execFileImpl }), []);
    assert.deepEqual(
      calls.map(({ file, args }) => [file, ...args]),
      [
        ['yt', '--version'],
        ['ff', '-version'],
      ],
    );
    assert.ok(calls.every(({ options }) => !options.shell && options.timeout === 10_000));
  });

  it('names the setting of each missing program', async () => {
    assert.deepEqual(await checkPrograms({ ytdlpPath: MISSING, ffmpegPath: MISSING }), [
      'yt-dlp not found (ENOENT); check YTDLP_PATH',
      'ffmpeg not found (ENOENT); check FFMPEG_PATH',
    ]);
  });

  it('reports a non-zero exit with the error output', async () => {
    const { execFileImpl } = standIn({ yt: "console.error('no python3'); process.exitCode = 127" });
    assert.deepEqual(await checkPrograms(PATHS, { execFileImpl }), [
      'yt-dlp exited with 127; check YTDLP_PATH (no python3)',
    ]);
  });

  it('kills and reports a program that does not answer in time', async () => {
    const { execFileImpl } = standIn({ yt: 'setInterval(() => {}, 1000)' });
    // Long enough for the healthy stand-in to finish on a busy machine.
    assert.deepEqual(await checkPrograms(PATHS, { execFileImpl, timeoutMs: 3000 }), [
      'yt-dlp did not answer within 3s; check YTDLP_PATH',
    ]);
  });

  it('reports a start error that is thrown', async () => {
    const execFileImpl = () => {
      throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' });
    };
    assert.deepEqual(await checkPrograms(PATHS, { execFileImpl }), [
      'yt-dlp could not run (EINVAL); check YTDLP_PATH',
      'ffmpeg could not run (EINVAL); check FFMPEG_PATH',
    ]);
  });

  it('stops the service before it logs in to Discord', async () => {
    const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
    const env = {
      ...process.env,
      DISCORD_PLAYER_TOKEN: 'not-a-real-token',
      DISCORD_GUILD_ID: '123456789012345678',
      DISCORD_VOICE_CHANNEL_ID: '223456789012345678',
      ECHODECK_PLAYER_KEY: `ed_0123abcd_${'K'.repeat(43)}`,
      ECHODECK_BASE_URL: '',
      YTDLP_COOKIES_FILE: '',
      YTDLP_EXTRA_ARGS: '',
      YTDLP_PATH: MISSING,
      FFMPEG_PATH: MISSING,
    };
    const { code, output } = await new Promise((resolve) => {
      execFile(process.execPath, [main], { env, timeout: 20_000 }, (err, stdout, stderr) =>
        resolve({ code: err?.code, output: stdout + stderr }),
      );
    });
    assert.equal(code, 1);
    assert.match(output, /yt-dlp not found \(ENOENT\); check YTDLP_PATH/);
    assert.match(output, /ffmpeg not found \(ENOENT\); check FFMPEG_PATH/);
    assert.doesNotMatch(output, /Discord login failed|Logged in/);
  });
});
