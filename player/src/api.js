// EchoDeck's player endpoints. Only uses a key with the player:state scope.

import { redact } from './log.js';

const TIMEOUT_MS = 10000;

export class ApiError extends Error {
  constructor(message, { status = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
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

export function createApi({ baseUrl, playerKey, fetchImpl = fetch }) {
  const root = `${baseUrl}/api/agent/v1`;

  async function request(path, init = {}) {
    let response;
    try {
      response = await fetchImpl(`${root}${path}`, {
        ...init,
        // Never follow a redirect: it could take the key to another host.
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          authorization: `Bearer ${playerKey}`,
          accept: 'application/json',
          ...(init.body ? { 'content-type': 'application/json' } : {}),
        },
      });
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      throw new ApiError(timedOut ? 'EchoDeck timed out' : 'EchoDeck unreachable');
    }

    let body = null;
    try {
      body = await response.json();
    } catch {
      // Not JSON (a proxy error page, say): handled below.
    }
    if (response.ok && body && typeof body === 'object') return body;

    const message = typeof body?.message === 'string' ? body.message.slice(0, 200) : '';
    throw new ApiError(
      redact(`HTTP ${response.status}${message ? `: ${message}` : ''}`, [playerKey]),
      {
        status: response.status,
        retryAfterMs: response.status === 429 ? retryAfterMs(response) : null,
      },
    );
  }

  function checked(body) {
    if (!isPlayerState(body)) throw new ApiError('EchoDeck sent an unexpected player state');
    return body;
  }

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
