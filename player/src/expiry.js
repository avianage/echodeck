// Clears a queue nobody has come back to, and turns shuffle off. The time of the last activity is kept
// in a small file, so a restart or an update doesn't start the wait again.

import fs from 'node:fs';
import path from 'node:path';
import { describe } from './log.js';

export const CHECK_INTERVAL_MS = 3600000;
const HOUR_MS = 3600000;
const FILE_NAME = 'last-activity.json'; // holds one time and nothing else

/** The saved time in ms, or null if there is none yet. Throws if it can't be used. */
function load(file, now) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const time = Date.parse(JSON.parse(text)?.lastActivity);
  // One in the future would put the expiry off for as long as the clock was wrong.
  if (Number.isNaN(time) || time > now) throw new Error('not a usable time');
  return time;
}

/** Replaces the file in one step, so a crash can't leave half of it. */
function save(file, time) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = `${JSON.stringify({ lastActivity: new Date(time).toISOString() })}\n`;
  fs.writeFileSync(`${file}.tmp`, text);
  fs.renameSync(`${file}.tmp`, file);
}

/**
 * Returns run(), to be called after every poll: it does its check when one is
 * due, first at startup and then hourly. It never rejects.
 *
 * @param {object} deps
 * @param {import('./player.js').Player} deps.player
 * @param {{isConnected: () => boolean}} deps.voice
 * @param {ReturnType<import('./api.js').createControlApi> | null} deps.control
 * @param {{queueExpireHours: number, stateDir: string}} deps.config
 */
export function createQueueExpiry({ player, voice, control, config, log, now = Date.now }) {
  const { queueExpireHours: hours, stateDir } = config;
  if (hours === 0) return async () => {};
  if (!control) {
    log.info('Waiting songs never expire: that needs ECHODECK_CONTROL_KEY');
    return async () => {};
  }

  const file = path.join(stateDir, FILE_NAME);
  let lastActivity;
  let nextCheckAt = 0;
  let saveFailed = false;
  let reported = null; // the last failure logged, so it isn't logged every hour

  function touch() {
    lastActivity = now();
    try {
      save(file, lastActivity);
      saveFailed = false;
    } catch (err) {
      if (!saveFailed) {
        log.warn(`Couldn't save the last activity in STATE_DIR (${err.code}); a restart resets it`);
      }
      saveFailed = true;
    }
  }

  try {
    lastActivity = load(file, now());
  } catch (err) {
    log.warn(`Couldn't read ${FILE_NAME} (${err.code ?? 'damaged'}); counting from now`);
  }
  if (!lastActivity) touch();
  player.onActivity = touch;

  return async function run() {
    // Without a current view of the room the check stays due.
    if (now() < nextCheckAt || !player.state || player.apiFailures > 0) return;
    nextCheckAt = now() + CHECK_INTERVAL_MS;

    // The wait only counts time away from voice with songs waiting.
    if (voice.isConnected() || player.state.queueLength === 0) {
      touch();
      return;
    }
    if (now() - lastActivity < hours * HOUR_MS) return;
    try {
      // First, because once the queue is empty there is no reason to try again.
      if (player.state.shuffle) await control.shuffle(false);
      const removed = await control.clear(); // never the current song
      reported = null;
      touch();
      if (removed === 0) return;
      const unit = hours === 1 ? 'hour' : 'hours';
      log.info(`Queue cleared after ${hours} ${unit} of inactivity; songs removed: ${removed}`);
      player.notify(`The queue was cleared after ${hours} ${unit} of inactivity.`);
    } catch (err) {
      const problem = describe(err);
      if (problem !== reported) {
        log.warn(`Couldn't clear the expired queue (${problem}); trying again every hour`);
      }
      reported = problem;
    }
  };
}
