/** @jest-environment node */
import { NextRequest } from 'next/server';
import { GET as listQueue, POST as addToQueue } from '@/app/api/agent/v1/queue/route';
import { GET as nowPlaying } from '@/app/api/agent/v1/now-playing/route';
import { POST as resolve } from '@/app/api/agent/v1/resolve/route';
import { generateApiKey } from '@/app/lib/apiKeyCrypto';
import { prismaClient } from '@/app/lib/db';
import { resolveMixedTrackLines } from '@/app/lib/playlistResolve';
import { logger } from '@/lib/logger';

jest.mock('@/app/lib/db', () => ({
  prismaClient: {
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
    agentAuditLog: { create: jest.fn() },
    apiKey: { findUnique: jest.fn(), update: jest.fn() },
    user: { findUnique: jest.fn() },
    blockedVideo: { findUnique: jest.fn() },
    currentStream: { findUnique: jest.fn() },
    stream: { findMany: jest.fn(), count: jest.fn(), create: jest.fn() },
  },
}));

jest.mock('@/app/lib/playlistResolve', () => ({
  ...jest.requireActual('@/app/lib/playlistResolve'),
  resolveMixedTrackLines: jest.fn(),
}));

jest.mock('@/lib/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const db = prismaClient as unknown as {
  $transaction: jest.Mock;
  $queryRaw: jest.Mock;
  apiKey: { findUnique: jest.Mock; update: jest.Mock };
  user: { findUnique: jest.Mock };
  blockedVideo: { findUnique: jest.Mock };
  currentStream: { findUnique: jest.Mock };
  stream: { findMany: jest.Mock; count: jest.Mock; create: jest.Mock };
};
const resolveMock = resolveMixedTrackLines as jest.Mock;

const ROOM = 'echo-user';
const { key, prefix, keyHash } = generateApiKey();
const TRACK = {
  title: 'Song',
  type: 'Youtube',
  url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
  extractedId: 'aaaaaaaaaaa',
  thumbnail: 'thumb.jpg',
};

let keyCount = 0;
/** Installs the stored key; each gets a fresh id, so rate-limit windows don't leak between tests. */
function storeKey(overrides: Record<string, unknown> = {}, owner: Record<string, unknown> = {}) {
  const record = {
    id: `key-${++keyCount}`,
    keyHash,
    userId: ROOM,
    scopes: ['queue:read', 'queue:add'],
    revokedAt: null,
    lastUsedAt: null,
    user: { isBanned: false, bannedUntil: null, deletedAt: null, ...owner },
    ...overrides,
  };
  db.apiKey.findUnique.mockImplementation(async ({ where }) =>
    where.prefix === prefix ? record : null,
  );
  return record;
}

function request(
  path: string,
  { auth = `Bearer ${key}` as string | null, body = undefined as unknown } = {},
) {
  return new NextRequest(`http://localhost/api/agent/v1/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: auth ? { authorization: auth } : {},
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  jest.resetAllMocks();
  delete process.env.RATE_LIMIT_AGENT;
  storeKey();
  db.apiKey.update.mockResolvedValue({});
  db.$transaction.mockImplementation((run) => run(db));
  db.user.findUnique.mockResolvedValue({ platformRole: 'CREATOR', isPublic: true });
  db.blockedVideo.findUnique.mockResolvedValue(null);
  db.currentStream.findUnique.mockResolvedValue(null);
  db.stream.findMany.mockResolvedValue([]);
  db.stream.count.mockResolvedValue(0);
  db.stream.create.mockImplementation(async ({ data }) => ({ id: 'new-stream', ...data }));
  resolveMock.mockResolvedValue([TRACK]);
});

describe('API key auth', () => {
  it('accepts a valid key and records its use', async () => {
    const { id } = storeKey();
    const res = await listQueue(request('queue'));
    expect(res.status).toBe(200);
    expect(db.apiKey.update).toHaveBeenCalledWith({
      where: { id },
      data: { lastUsedAt: expect.any(Date) },
    });
  });

  it('still succeeds when recording lastUsedAt fails', async () => {
    db.apiKey.update.mockRejectedValue(new Error('db down'));
    expect((await listQueue(request('queue'))).status).toBe(200);
  });

  it('does not rewrite lastUsedAt on every request', async () => {
    storeKey({ lastUsedAt: new Date() });
    await listQueue(request('queue'));
    expect(db.apiKey.update).not.toHaveBeenCalled();
  });

  const wrongSecret = `ed_${prefix}_${'A'.repeat(43)}`;
  it.each([
    ['no header', null],
    ['a non-bearer header', `Basic ${key}`],
    ['a malformed key', 'Bearer nonsense'],
    ['an unknown prefix', `Bearer ${generateApiKey().key}`],
    ['the right prefix with a wrong secret', `Bearer ${wrongSecret}`],
  ])('rejects %s with 401', async (_name, auth) => {
    const res = await listQueue(request('queue', { auth }));
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect(db.stream.findMany).not.toHaveBeenCalled();
  });

  it('rejects a revoked key', async () => {
    storeKey({ revokedAt: new Date() });
    expect((await listQueue(request('queue'))).status).toBe(401);
  });

  it.each([
    ['banned', { isBanned: true }],
    ['timed-out', { bannedUntil: new Date(Date.now() + 60_000) }],
    ['deleted', { deletedAt: new Date() }],
  ])('rejects a %s owner', async (_name, owner) => {
    storeKey({}, owner);
    expect((await listQueue(request('queue'))).status).toBe(401);
  });

  it('accepts an owner whose timeout has expired', async () => {
    storeKey({}, { bannedUntil: new Date(Date.now() - 1000) });
    expect((await listQueue(request('queue'))).status).toBe(200);
  });

  it('checks the scope of every route', async () => {
    storeKey({ scopes: ['queue:add'] });
    expect((await listQueue(request('queue'))).status).toBe(403);
    expect((await nowPlaying(request('now-playing'))).status).toBe(403);
    expect((await resolve(request('resolve', { body: { query: 'x' } }))).status).toBe(403);

    storeKey({ scopes: ['queue:read'] });
    expect((await addToQueue(request('queue', { body: { query: 'x' } }))).status).toBe(403);
    expect(db.stream.create).not.toHaveBeenCalled();
  });

  it('never logs the key or its hash', async () => {
    db.stream.findMany.mockRejectedValue(new Error('boom'));
    await listQueue(request('queue'));
    await addToQueue(request('queue', { body: { query: 'x' } }));
    const logged = JSON.stringify(
      [logger.info, logger.warn, logger.error].map((fn) => (fn as jest.Mock).mock.calls),
    );
    expect(logged).toContain('keyId');
    expect(logged).not.toContain(key);
    expect(logged).not.toContain(keyHash);
  });
});

describe('rate limit', () => {
  it('returns 429 with Retry-After, separately per key', async () => {
    process.env.RATE_LIMIT_AGENT = '2';
    storeKey();
    expect((await listQueue(request('queue'))).status).toBe(200);
    expect((await nowPlaying(request('now-playing'))).status).toBe(200);

    const limited = await listQueue(request('queue'));
    expect(limited.status).toBe(429);
    const retryAfter = Number(limited.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);

    storeKey();
    expect((await listQueue(request('queue'))).status).toBe(200);
  });
});

describe('GET /queue', () => {
  it("asks for the key's own room in play order and keeps that order", async () => {
    const row = (id: string, upvotes: number) => ({
      id,
      title: TRACK.title,
      type: TRACK.type,
      url: TRACK.url,
      extractedId: TRACK.extractedId,
      smallImg: TRACK.thumbnail,
      _count: { upvotes },
    });
    db.stream.findMany.mockResolvedValue([row('b', 3), row('a', 0)]);

    const res = await listQueue(request('queue?creatorId=someone-else'));

    expect(db.stream.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: ROOM, played: false },
        orderBy: [{ upvotes: { _count: 'desc' } }, { createdAt: 'asc' }],
      }),
    );
    expect(await res.json()).toEqual({
      queue: [
        { ...TRACK, id: 'b', upvotes: 3 },
        { ...TRACK, id: 'a', upvotes: 0 },
      ],
      shuffle: false,
    });
  });
});

describe('POST /queue', () => {
  const add = (body: unknown) => addToQueue(request('queue', { body }));

  it("adds to the key's own room, ignoring any room in the body", async () => {
    const res = await add({ query: ' some song ', creatorId: 'someone-else', userId: 'x' });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ stream: { ...TRACK, id: 'new-stream', upvotes: 0 } });
    expect(resolveMock).toHaveBeenCalledWith(['some song']);
    expect(db.stream.create.mock.calls[0][0].data).toMatchObject({
      userId: ROOM,
      addedById: ROOM,
    });
  });

  it('takes the room lock before counting', async () => {
    await add({ query: 'x' });
    expect(db.$queryRaw.mock.calls[0][0].join('?')).toContain('FOR UPDATE');
    expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      db.stream.count.mock.invocationCallOrder[0],
    );
  });

  it('rejects a blocked video', async () => {
    db.blockedVideo.findUnique.mockResolvedValue({ videoId: TRACK.extractedId });
    expect((await add({ query: 'x' })).status).toBe(400);
    expect(db.stream.create).not.toHaveBeenCalled();
  });

  it('rejects an add when the queue is full', async () => {
    db.stream.count.mockResolvedValue(200);
    expect((await add({ query: 'x' })).status).toBe(400);
    expect(db.stream.create).not.toHaveBeenCalled();
  });

  it('rejects an owner who is no longer a creator', async () => {
    db.user.findUnique.mockResolvedValue({ platformRole: 'MEMBER', isPublic: true });
    expect((await add({ query: 'x' })).status).toBe(403);
    expect(db.stream.create).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid JSON', '{'],
    ['a missing query', {}],
    ['a blank query', { query: '  ' }],
    ['a playlist link', { query: 'https://www.youtube.com/playlist?list=PL123' }],
  ])('rejects %s without resolving', async (_name, body) => {
    expect((await add(body)).status).toBe(400);
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it('accepts track links', async () => {
    expect((await add({ query: 'https://youtu.be/aaaaaaaaaaa?si=1' })).status).toBe(201);
    expect((await add({ query: 'https://open.spotify.com/track/abc123' })).status).toBe(201);
  });

  it('returns 404 when nothing matches', async () => {
    resolveMock.mockResolvedValue([]);
    expect((await add({ query: 'x' })).status).toBe(404);
  });
});

describe('GET /now-playing', () => {
  it('returns null when nothing is playing', async () => {
    const res = await nowPlaying(request('now-playing'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ nowPlaying: null, shuffle: false });
  });

  it('returns the current track', async () => {
    const updatedAt = new Date('2026-12-21T00:00:00.000Z');
    const { thumbnail, ...rest } = TRACK;
    db.currentStream.findUnique.mockResolvedValue({
      isPaused: false,
      currentTime: 12,
      updatedAt,
      stream: { id: 's1', ...rest, smallImg: thumbnail },
    });
    const res = await nowPlaying(request('now-playing'));
    expect(db.currentStream.findUnique.mock.calls[0][0].where).toEqual({ userId: ROOM });
    expect(await res.json()).toEqual({
      nowPlaying: {
        ...TRACK,
        id: 's1',
        isPaused: false,
        currentTime: 12,
        updatedAt: updatedAt.toISOString(),
      },
      shuffle: false,
    });
  });
});

describe('POST /resolve', () => {
  it('returns metadata only and writes nothing', async () => {
    resolveMock.mockResolvedValue([{ ...TRACK, audioUrl: 'https://x.googlevideo.com/a' }]);
    const res = await resolve(request('resolve', { body: { query: 'x' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ track: TRACK });
    expect(db.stream.create).not.toHaveBeenCalled();
  });
});
