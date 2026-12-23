// yt-dlp -> ffmpeg -> Ogg/Opus, as in bot/voice.js. The URL is built here from
// a checked video id; EchoDeck never supplies a media URL. yt-dlp picks its own
// YouTube client: those change often, so keep yt-dlp current rather than pin one here
// (YTDLP_EXTRA_ARGS can, when a workaround is needed).

import { spawn } from 'node:child_process';

export const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const STDERR_TAIL = 2000;

export function ytdlpArgs(videoId, cookiesFile, extraArgs = []) {
  if (!VIDEO_ID.test(videoId)) throw new Error('Not a YouTube video id');
  // prettier-ignore
  const args = [
    '--format', 'bestaudio[audio_channels<=2]/bestaudio',
    '--no-playlist',
    '--no-cache-dir',
    '--quiet',
    '--js-runtimes', 'node',
    '--retries', '10',
    '--fragment-retries', '10',
    '--retry-sleep', '1',
    '--socket-timeout', '30',
    '--output', '-',
  ];
  if (cookiesFile) args.push('--cookies', cookiesFile);
  args.push(...extraArgs); // checked in config.js; last, so they override the ones above
  args.push('--', `https://www.youtube.com/watch?v=${videoId}`);
  return args;
}

// prettier-ignore
export const FFMPEG_ARGS = [
  '-hide_banner', '-loglevel', 'error',
  '-i', 'pipe:0',
  '-vn', '-ac', '2',
  '-c:a', 'libopus', '-b:a', '128k',
  '-f', 'ogg', 'pipe:1',
];

/** The end of a program's error output; only its ERROR lines when it has some. */
function tail(stream) {
  let text = '';
  stream?.on('data', (chunk) => {
    text = (text + chunk).slice(-STDERR_TAIL);
  });
  return () => {
    const errors = text.split(/\r?\n/).filter((line) => line.startsWith('ERROR:'));
    return (errors.length ? errors.join(' ') : text).replace(/\s+/g, ' ').trim().slice(-500);
  };
}

/**
 * Starts the pipeline. failed() is true once either process failed (not when
 * killed by kill()); exited() resolves when both have exited.
 */
export function spawnPipeline({
  videoId,
  ytdlpPath,
  ffmpegPath,
  cookiesFile,
  extraArgs,
  spawnImpl = spawn,
}) {
  const args = ytdlpArgs(videoId, cookiesFile, extraArgs);
  const options = { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }; // no shell
  const ytdlp = spawnImpl(ytdlpPath, args, options);
  const ffmpeg = spawnImpl(ffmpegPath, FFMPEG_ARGS, {
    ...options,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const ytdlpErrors = tail(ytdlp.stderr);
  const ffmpegErrors = tail(ffmpeg.stderr);

  // A program that never started has no pid, and killing it can throw (EINVAL on Windows).
  const killBoth = () => {
    for (const child of [ytdlp, ffmpeg]) if (child.pid !== undefined) child.kill('SIGKILL');
  };
  let killed = false;
  let failure = null;
  const failureListeners = [];
  const fail = (reason) => {
    if (killed || failure) return;
    failure = reason;
    killBoth(); // don't let ffmpeg spend minutes on a truncated stream
    for (const listener of failureListeners) listener(reason);
  };
  const exitOf = (child, name, setting, errors) =>
    new Promise((resolve) => {
      child.on('error', (err) => {
        const problem = err.code === 'ENOENT' ? 'not found' : 'could not start';
        fail(`${name} ${problem} (${err.code ?? err.message}); check ${setting}`);
        resolve();
      });
      child.on('close', (code) => {
        if (code !== 0) fail(`${name} exited with ${code}${errors() ? `: ${errors()}` : ''}`);
        resolve();
      });
    });
  const done = Promise.all([
    exitOf(ytdlp, 'yt-dlp', 'YTDLP_PATH', ytdlpErrors),
    exitOf(ffmpeg, 'ffmpeg', 'FFMPEG_PATH', ffmpegErrors),
  ]);

  ffmpeg.stdin.on('error', (err) => {
    if (err.code !== 'EPIPE') fail(`ffmpeg input failed (${err.code})`);
  });
  ytdlp.stdout.pipe(ffmpeg.stdin);

  return {
    output: ffmpeg.stdout,
    failed: () => failure,
    onFailure: (listener) => failureListeners.push(listener),
    exited: (timeoutMs) =>
      Promise.race([done, new Promise((resolve) => setTimeout(resolve, timeoutMs).unref())]),
    kill() {
      killed = true;
      killBoth();
    },
  };
}
