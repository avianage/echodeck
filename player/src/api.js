// EchoDeck's agent API. The player follows the room with one key (player:state
// only); the slash commands change it with another.

import { redact } from './log.js';

const TIMEOUT_MS = 10000;
const ADD_TIMEOUT_MS = 30000; // EchoDeck looks songs up before it answers; a playlist takes up to 20 s

export class ApiError extends Error {
  constructor(message, { status = null, retryAfterMs = null, detail = '' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.detail = detail; // EchoDeck's own message
  }
}

function retryAfterMs(response) {
  const value = response.headers.get('retry-after')?.trim() ?? '';
  return /^\d{1,6}$/.test(value) ? Number(value) * 1000 : null;
}

function isPlayerState(body) {
  const current = body?.current;
  return (
    Number.isInteger(body?.version) &&
    typeof body.isPaused === 'boolean' &&
    Number.isInteger(body.queueLength) &&
    (current === null ||
      (typeof current?.id === 'string' &&
        typeof current.extractedId === 'string' &&
        typeof current.title === 'string'))
  );
}

/** Sends requests with one key. */
function createClient({ baseUrl, key, fetchImpl }) {
  const root = `${baseUrl}/api/agent/v1`;

  return async function request(path, { timeoutMs = TIMEOUT_MS, ...init } = {}) {
    let response;
    try {
      response = await fetchImpl(`${root}${path}`, {
        ...init,
        // Never follow a redirect: it could take the key to another host.
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          authorization: `Bearer ${key}`,
          accept: 'application/json',
          ...(init.body ? { 'content-type': 'application/json' } : {}),
        },
      });
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      throw new ApiError(timedOut ? 'EchoDeck timed out' : 'EchoDeck unreachable');
    }

    if (response.status === 204) return {};
    let body = null;
    try {
      body = await response.json();
    } catch {
      // Not JSON (a proxy error page, say): handled below.
    }
    if (response.ok && body && typeof body === 'object') return body;

    const message = typeof body?.message === 'string' ? body.message.slice(0, 200) : '';
    const detail = redact(message, [key]);
    throw new ApiError(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`, {
      status: response.status,
      retryAfterMs: response.status === 429 ? retryAfterMs(response) : null,
      detail,
    });
  };
}

function checked(body) {
  if (!isPlayerState(body)) throw new ApiError('EchoDeck sent an unexpected player state');
  return body;
}

export function createApi({ baseUrl, playerKey, fetchImpl = fetch }) {
  const request = createClient({ baseUrl, key: playerKey, fetchImpl });

  return {
    /** The full state, or { unchanged: true, version } if sinceVersion is still current. */
    async getState(sinceVersion) {
      const query = Number.isInteger(sinceVersion) ? `?sinceVersion=${sinceVersion}` : '';
      const body = await request(`/player-state${query}`);
      if (body.unchanged === true && body.version === sinceVersion) return body;
      return checked(body);
    },

    /** Reports that finishedStreamId ended (null: start an idle room). Returns the new state. */
    async advance(finishedStreamId) {
      const body = await request('/player/advance', {
        method: 'POST',
        body: JSON.stringify({ finishedStreamId }),
      });
      return checked(body);
    },
  };
}

function isPlaylistResult(body) {
  const { blocked, duplicate, unresolved, queueFull } = body?.skipped ?? {};
  const counts = [body?.added, body?.totalFound, blocked, duplicate, unresolved, queueFull];
  return (
    counts.every(Number.isInteger) &&
    Array.isArray(body.titles) &&
    body.titles.every((title) => typeof title === 'string')
  );
}

const isTrack = (track) => typeof track?.id === 'string' && typeof track.title === 'string';

/** What the slash commands need. After a 429 it sends nothing until Retry-After has passed. */
export function createControlApi({ baseUrl, controlKey, fetchImpl = fetch, now = Date.now }) {
  const send = createClient({ baseUrl, key: controlKey, fetchImpl });
  let blockedUntil = 0;

  async function request(path, init) {
    const wait = blockedUntil - now();
    if (wait > 0) throw new ApiError('Waiting after HTTP 429', { status: 429, retryAfterMs: wait });
    try {
      return await send(path, init);
    } catch (err) {
      if (err.retryAfterMs) blockedUntil = now() + err.retryAfterMs;
      throw err;
    }
  }
  const post = (path, body, options) =>
    request(path, { method: 'POST', body: JSON.stringify(body), ...options });

  return {
    /**
     * The unplayed tracks and whether shuffle is on. They are in play order only
     * while it is off. An older EchoDeck doesn't send shuffle.
     */
    async queue() {
      const { queue, shuffle = false } = await request('/queue');
      if (!Array.isArray(queue) || !queue.every(isTrack)) {
        throw new ApiError('EchoDeck sent an unexpected queue');
      }
      return { queue, shuffle };
    },

    /** Adds the track that matches a link or search text, and returns it. */
    async add(query) {
      const { stream } = await post('/queue', { query }, { timeoutMs: ADD_TIMEOUT_MS });
      if (!isTrack(stream)) throw new ApiError('EchoDeck sent an unexpected track');
      return stream;
    },

    /** Adds a playlist. Returns { added, skipped, totalFound, titles }. */
    async addPlaylist(url) {
      const result = await post('/queue/playlist', { url }, { timeoutMs: ADD_TIMEOUT_MS });
      if (!isPlaylistResult(result)) throw new ApiError('EchoDeck sent an unexpected result');
      return result;
    },

    /** Removes every waiting track, not the current one. Returns how many. */
    async clear() {
      const { removed } = await request('/queue', { method: 'DELETE' });
      if (!Number.isInteger(removed)) throw new ApiError('EchoDeck sent an unexpected result');
      return removed;
    },

    async remove(id) {
      await request(`/queue/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    /** The current track with isPaused, or null. */
    async nowPlaying() {
      const { nowPlaying } = await request('/now-playing');
      if (nowPlaying !== null && !isTrack(nowPlaying)) {
        throw new ApiError('EchoDeck sent an unexpected track');
      }
      return nowPlaying;
    },

    /** Skips fromStreamId if it is still current (409 if not). Returns the new player state. */
    skip: async (fromStreamId) => checked(await post('/skip', { fromStreamId })),

    /** Ends the current track and empties the queue. Returns the new player state. */
    stop: async () => checked(await post('/stop', {})),

    /** Turns shuffle on or off, or toggles it if enabled is undefined. Returns the new setting. */
    async shuffle(enabled) {
      const { shuffle } = await post('/shuffle', { enabled });
      if (typeof shuffle !== 'boolean') throw new ApiError('EchoDeck sent an unexpected result');
      return shuffle;
    },

    /** action is "pause" or "resume". Returns the new player state. */
    playback: async (action) => checked(await post('/playback', { action })),
  };
}
