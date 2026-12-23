// Checks at startup that yt-dlp and ffmpeg run. Without this, a wrong path would
// fail every track in turn and work through the whole queue.

import { execFile } from 'node:child_process';

const CHECK_TIMEOUT_MS = 10000;

/** Runs a program's version command; resolves to what went wrong, or null. */
function problemWith({ name, setting, file, args }, { timeoutMs, execFileImpl }) {
  return new Promise((resolve) => {
    const options = { timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true }; // no shell
    const done = (err, _stdout, stderr) => {
      if (!err) return resolve(null);
      let problem;
      if (err.killed) problem = `did not answer within ${timeoutMs / 1000}s`;
      else if (err.code === 'ENOENT') problem = 'not found (ENOENT)';
      else if (typeof err.code === 'number') problem = `exited with ${err.code}`;
      else problem = `could not run (${err.code ?? err.signal ?? err.message})`;
      const detail = String(stderr ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(-300);
      resolve(`${name} ${problem}; check ${setting}${detail ? ` (${detail})` : ''}`);
    };
    try {
      execFileImpl(file, args, options, done);
    } catch (err) {
      done(err); // some start errors are thrown, e.g. for a .bat file on Windows
    }
  });
}

/** Resolves to a list of problems, empty when both programs run. */
export async function checkPrograms(
  { ytdlpPath, ffmpegPath },
  { timeoutMs = CHECK_TIMEOUT_MS, execFileImpl = execFile } = {},
) {
  const programs = [
    { name: 'yt-dlp', setting: 'YTDLP_PATH', file: ytdlpPath, args: ['--version'] },
    { name: 'ffmpeg', setting: 'FFMPEG_PATH', file: ffmpegPath, args: ['-version'] },
  ];
  const problems = await Promise.all(
    programs.map((program) => problemWith(program, { timeoutMs, execFileImpl })),
  );
  return problems.filter(Boolean);
}
