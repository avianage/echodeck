// What each command does, whichever interface it came from. They change the room
// through EchoDeck with ECHODECK_CONTROL_KEY; the player then follows the room.

import { ApiError } from './api.js';
import { describe } from './log.js';

export const RATE_WINDOW_MS = 10000;
export const LISTING_TTL_MS = 5 * 60000;
export const MAX_QUERY_LENGTH = 500;
export const TOO_FAST = "You're sending commands too fast. Wait a few seconds.";
const QUEUE_SHOWN = 10;
const TITLES_SHOWN = 3;
const NEXT_SHOWN = 5;

/** What the interfaces say about each command. */
export const DESCRIPTIONS = {
  play: 'Add a song to the queue',
  playlist: 'Add a playlist to the queue',
  queue: 'Show the next songs',
  nowplaying: 'Show the current song',
  status: 'Show what the player is doing',
  skip: 'Skip the current song',
  pause: 'Pause the music',
  resume: 'Resume the music',
  shuffle: 'Put the queue in a new random order',
  remove: 'Remove a song from the queue',
  clear: 'Remove every waiting song; the current one keeps playing',
  stop: 'Stop the music, empty the queue and leave the voice channel',
};

/** Something to tell the user that isn't a fault. */
class Refusal extends Error {}

const songs = (count) => `${count} ${count === 1 ? 'song' : 'songs'}`;

/** What /playlist did: how many songs were added, which first, and why others weren't. */
function playlistSummary({ added, skipped, totalFound, titles }, format) {
  const { blocked, duplicate, unresolved, queueFull } = skipped;
  // EchoDeck only looks at a playlist's first songs; the others are in neither count.
  const overLimit = totalFound - added - blocked - duplicate - unresolved - queueFull;
  const reasons = [
    [blocked, 'blocked'],
    [duplicate, 'already queued'],
    [unresolved, 'not found'],
    [queueFull, "didn't fit in the queue"],
    [overLimit, 'over the limit for one playlist'],
  ].filter(([count]) => count > 0);

  const lines = [added > 0 ? `Added ${songs(added)} from the playlist.` : 'No songs were added.'];
  if (reasons.length) {
    const total = reasons.reduce((sum, [count]) => sum + count, 0);
    const list = reasons.map(([count, reason]) => `${count} ${reason}`).join(', ');
    lines.push(`Skipped ${total}: ${list}.`);
  }
  if (added > 0 && titles.length) {
    const first = titles.slice(0, TITLES_SHOWN).map((title) => format.song({ title }));
    const more = added - first.length;
    lines.push(`${first.join(', ')}${more > 0 ? ` and ${more} more` : ''}`);
  }
  return lines.join('\n');
}

/** Like "2d 3h 4m"; seconds only in the first minute. */
function duration(seconds) {
  if (seconds < 60) return `${seconds}s`;
  const parts = [
    [Math.floor(seconds / 86400), 'd'],
    [Math.floor(seconds / 3600) % 24, 'h'],
    [Math.floor(seconds / 60) % 60, 'm'],
  ];
  return parts
    .filter(([value]) => value > 0)
    .map(([value, unit]) => `${value}${unit}`)
    .join(' ');
}

/** The result of getStatus() as text. */
function statusText({ room, voice, uptimeSeconds }, format) {
  const lines = [];
  if (!room) {
    lines.push("EchoDeck hasn't answered yet, so I don't know what's playing.");
  } else {
    if (!room.upToDate) lines.push("EchoDeck isn't answering. This is what I last saw:");
    if (room.title === null) lines.push('Nothing is playing.');
    else lines.push(`${room.isPaused ? 'Paused' : 'Now playing'}: ${format.song(room)}`);
    lines.push(`Queue: ${songs(room.queueLength)}`);
  }
  const people = `${voice.humans} ${voice.humans === 1 ? 'person' : 'people'}`;
  const where = `${voice.connected ? 'in' : 'not in'} ${format.text(voice.channelName)}`;
  lines.push(`Voice channel: I'm ${where}, with ${people} there`);
  lines.push(`Uptime: ${duration(uptimeSeconds)}`);
  return lines.join('\n');
}

/** What to tell the user about a failed request. */
function friendlyError(name, err) {
  if (err instanceof Refusal) return err.message;
  if (!(err instanceof ApiError)) return 'Something went wrong. Try again in a moment.';
  const { status, detail } = err;
  if (status === 429) {
    const seconds = Math.ceil((err.retryAfterMs ?? 0) / 1000);
    return `Too many requests. Try again ${seconds > 0 ? `in ${seconds}s` : 'in a moment'}.`;
  }
  if (status === 401 || status === 403) {
    return "I'm not allowed to do that. The bot's owner needs to check its EchoDeck key.";
  }
  if (name === 'play') {
    if (status === 400 && /queue is full/i.test(detail)) return 'Queue is full.';
    if (status === 400 && /blocked/i.test(detail)) return 'That song is blocked.';
    if (status === 400 && /unsupported link/i.test(detail)) {
      return 'I can only add a YouTube video, a Spotify track or search words.';
    }
    if (status === 400) return "I couldn't use that. Try a link or other search words.";
    if (status === 404) return "I couldn't find that song.";
  }
  if (name === 'playlist') {
    if (status === 400 && /queue is full/i.test(detail)) return 'Queue is full.';
    if (status === 400) return "That isn't a YouTube or Spotify playlist link.";
    if (status === 404) return "I couldn't load that playlist. It may be private or empty.";
    if (status === 503) return 'Loading that playlist took too long. Try again later.';
  }
  // The songs may have been added even though no answer arrived.
  if ((name === 'play' || name === 'playlist') && status === null) {
    return "EchoDeck didn't answer. Check /queue before trying again.";
  }
  if (name === 'skip' && status === 409) return 'That song is already over.';
  if ((name === 'pause' || name === 'resume') && status === 409) return 'Nothing is playing.';
  if (name === 'remove' && status === 404) return 'That song is no longer in the queue.';
  return "EchoDeck isn't responding. Try again in a moment.";
}

/** Links in an error keep their address but lose their query string. */
const withoutQueries = (text) => text.replace(/\?\S*/g, '');

/** Allows `limit` commands per person or chat in any RATE_WINDOW_MS. */
export function createRateLimit({ limit, now }) {
  const used = new Map(); // id -> times
  return (who) => {
    const since = now() - RATE_WINDOW_MS;
    for (const [id, times] of used) if (times.at(-1) <= since) used.delete(id);
    const times = (used.get(who) ?? []).filter((time) => time > since);
    if (times.length >= limit) return false;
    used.set(who, [...times, now()]);
    return true;
  };
}

/**
 * Returns the commands by name. Each takes its arguments and returns the text to
 * show, or throws. Only `/remove` and `/queue` need userId.
 *
 * @param {object} deps
 * @param {ReturnType<import('./api.js').createControlApi>} deps.control
 * @param {import('./player.js').Player} deps.player
 * @param {() => ReturnType<import('./status.js').getStatus>} deps.status
 * @param {{song: (track: {title: string}) => string, text: (text: string) => string}} deps.format
 *   Makes titles and names from outside safe to show in this interface.
 */
export function createActions({ control, player, status, format, now = Date.now }) {
  const listings = new Map(); // user id -> { at, queue }: what /queue last showed them
  const show = format.song;

  async function setPlayback(action) {
    void player.adopt(await control.playback(action));
  }

  return {
    async play({ query }) {
      const track = await control.add(query);
      void player.activity();
      return `Added ${show(track)} to the queue.`;
    },

    async playlist({ url }) {
      const result = await control.addPlaylist(url);
      if (result.added > 0) void player.activity();
      return playlistSummary(result, format);
    },

    async queue({ userId }) {
      const queue = await control.queue();
      for (const [id, { at }] of listings) if (now() - at >= LISTING_TTL_MS) listings.delete(id);
      listings.set(userId, { at: now(), queue });
      if (queue.length === 0) return 'The queue is empty.';
      const lines = queue.slice(0, QUEUE_SHOWN).map((track, i) => `${i + 1}. ${show(track)}`);
      const total = `${songs(queue.length)} in the queue`;
      const shown = queue.length > QUEUE_SHOWN ? `, first ${QUEUE_SHOWN} shown` : '';
      return `${total}${shown}:\n${lines.join('\n')}`;
    },

    async nowplaying() {
      const track = await control.nowPlaying();
      if (!track) return 'Nothing is playing.';
      return `${track.isPaused ? 'Paused' : 'Now playing'}: ${show(track)}`;
    },

    async status() {
      return statusText(await status(), format);
    },

    async skip() {
      const current = player.current;
      if (!current) throw new Refusal('Nothing is playing.');
      // With the id, two people skipping at once skip one song, not two.
      void player.adopt(await control.skip(current.id));
      return `Skipped ${show(current)}.`;
    },

    async pause() {
      await setPlayback('pause');
      return 'Paused.';
    },

    async resume() {
      await setPlayback('resume');
      return 'Resumed.';
    },

    async shuffle() {
      const { shuffled, next } = await control.shuffle();
      // The numbers below are the new ones, so /remove must not use an older list.
      listings.clear();
      if (shuffled === 0) return 'The queue is empty.';
      const lines = next.slice(0, NEXT_SHOWN).map((track, i) => `${i + 1}. ${show(track)}`);
      return `Shuffled ${songs(shuffled)}. Next up:\n${lines.join('\n')}`;
    },

    async remove({ position, userId }) {
      // Use the list this person saw, so a queue that has moved since can't
      // make them remove a different song.
      const seen = listings.get(userId);
      const fresh = seen && now() - seen.at < LISTING_TTL_MS;
      const queue = fresh ? seen.queue : await control.queue();
      const track = queue[position - 1];
      if (!track) throw new Refusal(`There is no song at position ${position}. Check /queue.`);
      await control.remove(track.id);
      return `Removed ${show(track)}.`;
    },

    async clear() {
      const removed = await control.clear();
      if (removed === 0) return 'The queue is already empty.';
      const rest = player.current ? ' The current song keeps playing.' : '';
      return `Removed ${songs(removed)} from the queue.${rest}`;
    },

    async stop() {
      void player.adopt(await control.stop(), { leaveIfIdle: true });
      return 'Stopped the music and emptied the queue.';
    },
  };
}

/**
 * Runs one command. Never throws: returns the text to show and the outcome, "ok",
 * "refused" or "failed". A failure is logged here, before anything is answered,
 * so a failed answer can't hide it.
 */
export async function runAction({ actions, name, args, log }) {
  try {
    return { outcome: 'ok', text: await actions[name](args) };
  } catch (err) {
    const outcome = err instanceof Refusal ? 'refused' : 'failed';
    if (outcome === 'failed') log.warn(`/${name} failed: ${withoutQueries(describe(err))}`);
    return { outcome, text: friendlyError(name, err) };
  }
}
