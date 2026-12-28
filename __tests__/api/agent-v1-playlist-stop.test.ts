/** @jest-environment node */
import { NextRequest } from 'next/server';
import { POST as addPlaylist } from '@/app/api/agent/v1/queue/playlist/route';
import { DELETE as clear } from '@/app/api/agent/v1/queue/route';
import { POST as stop } from '@/app/api/agent/v1/stop/route';
import { parsePlaylistUrl } from '@/app/lib/agentPlaylist';
import { API_KEY_SCOPES, generateApiKey } from '@/app/lib/apiKeyCrypto';
import { prismaClient } from '@/app/lib/db';
import {
  fetchYouTubePlaylist,
  getAllSpotifyPlaylistTracks,
  resolveYouTubeMatch,
} from '@/app/lib/playlistResolve';
import { broadcastToStream } from '@/app/lib/sseManager';
import { logger } from '@/lib/logger';

jest.mock('@/app/lib/sseManager', () => ({ broadcastToStream: jest.fn() }));
jest.mock('@/lib/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('@/app/lib/playlistResolve', () => ({
  ...jest.requireActual('@/app/lib/playlistResolve'),
  fetchYouTubePlaylist: jest.fn(),
  getAllSpotifyPlaylistTracks: jest.fn(),
  resolveYouTubeMatch: jest.fn(),
}));
jest.mock('@/app/lib/db', () => ({ prismaClient: {} }));

const youtube = fetchYouTubePlaylist as jest.Mock;
const spotify = getAllSpotifyPlaylistTracks as jest.Mock;
const search = resolveYouTubeMatch as jest.Mock;

const ROOM = 'echo-user';
const YT_URL = 'https://www.youtube.com/playlist?list=PLsecret123';
const SPOTIFY_URL = 'https://open.spotify.com/playlist/abc123?si=private';
const { key, keyHash } = generateApiKey();

type Track = {
  id: string;
  userId: string;
  title: string;
  extractedId: string;
  played: boolean;
  createdAt: Date;
  [column: string]: unknown;
};
type Row = { streamId: string | null; isPaused: boolean; stateVersion: number };

let tracks: Track[];
let row: Row | null;
let blocked: string[];
let audit: Record<string, unknown>[];
let role: string;
let apiKeyRecord: Record<string, unknown>;
let roomLocked: boolean;
let unlockedAccess: string[];
let keyCount = 0;

/* eslint-disable @typescript-eslint/no-explicit-any */
// In-memory tables. Unlike Postgres, transactions here run one at a time even
// without a lock, so inside them every access also checks the lock was taken.
function installFakeDb() {
  const matches = (t: Track, where: Record<string, any>) =>
    Object.entries(where).every(([column, value]) =>
      value && typeof value === 'object' ? t[column] !== value.not : t[column] === value,
    );
  let inTransaction = false;
  let turn: Promise<unknown> = Promise.resolve();
  const guarded = (name: string, run: (args: any) => any) => async (args: any) => {
    if (inTransaction && !roomLocked) unlockedAccess.push(name);
    return run(args);
  };

  const db: any = {
    $transaction: (run: any) => {
      const result = turn.then(async () => {
        inTransaction = true;
        roomLocked = false;
        try {
          return await run(db);
        } finally {
          inTransaction = false;
        }
      });
      turn = result.catch(() => {});
      return result;
    },
    $queryRaw: async (sql: TemplateStringsArray, roomId: string) => {
      if (sql.join('').includes('FOR UPDATE') && roomId === ROOM) roomLocked = true;
      return [];
    },
    $executeRaw: async (_sql: TemplateStringsArray, roomId: string) => {
      if (row && roomId === ROOM) row.stateVersion++;
    },
    apiKey: { findUnique: async () => apiKeyRecord, update: async () => ({}) },
    agentAuditLog: { create: async ({ data }: any) => audit.push(data) },
    user: {
      findUnique: guarded('user.findUnique', () => ({ platformRole: role, isPublic: true })),
    },
    blockedVideo: {
      findMany: async ({ where }: any) =>
        blocked.filter((id) => where.videoId.in.includes(id)).map((videoId) => ({ videoId })),
    },
    currentStream: {
      findUnique: guarded('currentStream.findUnique', () => {
        const id = row?.streamId;
        return row && { ...row, stream: tracks.find((t) => t.id === id) ?? null };
      }),
      update: guarded('currentStream.update', ({ data: { stateVersion, ...data } }) => {
        row = { ...row!, ...data, stateVersion: row!.stateVersion + stateVersion.increment };
      }),
    },
    stream: {
      count: async ({ where }: any) => tracks.filter((t) => matches(t, where)).length,
      findMany: guarded('stream.findMany', ({ where }) =>
        tracks
          .filter((t) => matches(t, where))
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
      ),
      createMany: guarded('stream.createMany', ({ data }) => {
        for (const t of data) tracks.push({ id: `new-${tracks.length}`, played: false, ...t });
      }),
      updateMany: guarded('stream.updateMany', ({ where, data }) => {
        for (const t of tracks) if (matches(t, where)) Object.assign(t, data);
      }),
      deleteMany: guarded('stream.deleteMany', ({ where }) => {
        const before = tracks.length;
        tracks = tracks.filter((t) => !matches(t, where));
        return { count: before - tracks.length };
      }),
    },
  };
  Object.assign(prismaClient, db);
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** An 11-character video id. */
const vid = (name: string | number) => `${name}`.padEnd(11, '_');
const track = (id: string, overrides: Partial<Track> = {}): Track => ({
  id,
  userId: ROOM,
  title: `Title ${id}`,
  type: 'Youtube',
  url: `url-${id}`,
  extractedId: vid(id),
  smallImg: '',
  played: false,
  createdAt: new Date(1000 + id.charCodeAt(0)),
  ...overrides,
});
const ytPlaylist = (names: (string | number)[]) => ({
  title: 'Secret list',
  videos: names.map((n) => ({ id: vid(n), title: `Video ${n}`, thumbnail: 't', url: 'u' })),
});
const range = (length: number) => Array.from({ length }, (_, i) => `n${i}`);
const spotifyItem = (name: string) => ({
  track: { name, artists: [{ name: 'X' }, { name: 'Y' }] },
});

function setScopes(scopes: readonly string[]) {
  apiKeyRecord = {
    id: `playlist-key-${++keyCount}`, // a fresh rate-limit window for each
    keyHash,
    userId: ROOM,
    scopes,
    revokedAt: null,
    lastUsedAt: new Date(),
    user: { isBanned: false, bannedUntil: null, deletedAt: null },
  };
}
function request(path: string, method: string, body?: unknown) {
  return new NextRequest(`http://localhost/api/agent/v1/${path}`, {
    method,
    headers: { authorization: `Bearer ${key}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const doPlaylist = (body: unknown = { url: YT_URL }) =>
  addPlaylist(request('queue/playlist', 'POST', body));
const doClear = () => clear(request('queue', 'DELETE'));
const doStop = (body?: unknown) => stop(request('stop', 'POST', body));

const unplayed = () => tracks.filter((t) => t.userId === ROOM && !t.played);
const NONE_SKIPPED = { blocked: 0, duplicate: 0, unresolved: 0, queueFull: 0 };

/** Track `a` is playing; `b` and `c` are queued; `x` belongs to another room. */
beforeEach(() => {
  jest.resetAllMocks();
  delete process.env.RATE_LIMIT_AGENT;
  delete process.env.AGENT_PLAYLIST_MAX_TRACKS;
  delete process.env.AGENT_PLAYLIST_MAX_SPOTIFY_TRACKS;
  tracks = [
    track('a', { played: true, isLive: true }),
    track('b'),
    track('c'),
    track('x', { userId: 'someone-else' }),
  ];
  row = { streamId: 'a', isPaused: true, stateVersion: 10 };
  blocked = [];
  audit = [];
  role = 'CREATOR';
  unlockedAccess = [];
  installFakeDb();
  setScopes(API_KEY_SCOPES);
  youtube.mockResolvedValue(ytPlaylist(['d', 'e']));
  search.mockImplementation(async (query: string) => ({ id: vid(query[0]), thumbnail: 't' }));
});
afterEach(() => {
  jest.useRealTimers();
  expect(unlockedAccess).toEqual([]);
});

describe('access', () => {
  it.each([
    ['queue:add', doPlaylist, 201],
    ['queue:remove', doClear, 200],
    ['playback:control', doStop, 200],
  ])('requires %s', async (scope, call, success) => {
    setScopes(API_KEY_SCOPES.filter((s) => s !== scope));
    expect((await call()).status).toBe(403);
    expect(tracks).toHaveLength(4);
    expect(row).toMatchObject({ streamId: 'a', stateVersion: 10 });
    expect(audit).toEqual([]);
    expect(youtube).not.toHaveBeenCalled();

    setScopes([scope]);
    expect((await call()).status).toBe(success);
  });

  it('counts all three against the per-key limit', async () => {
    process.env.RATE_LIMIT_AGENT = '2';
    await doPlaylist();
    await doClear();
    const limited = await doStop();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
    expect(row!.streamId).toBe('a');
  });
});

describe('playlist links', () => {
  it.each([
    [YT_URL, 'Youtube', 'PLsecret123'],
    ['https://youtube.com/watch?v=aaaaaaaaaaa&list=PL_1-2', 'Youtube', 'PL_1-2'],
    ['https://music.youtube.com/playlist?list=OLAK5uy', 'Youtube', 'OLAK5uy'],
    ['https://music.youtube.com/playlist?list=PL_1-2&si=x', 'Youtube', 'PL_1-2'],
    ['https://music.youtube.com/playlist?list=RDCLAK5uy_a-b', 'Youtube', 'RDCLAK5uy_a-b'],
    ['https://music.youtube.com/watch?v=aaaaaaaaaaa&list=PL1', 'Youtube', 'PL1'],
    ['https://youtu.be/aaaaaaaaaaa?list=PL1', 'Youtube', 'PL1'],
    [SPOTIFY_URL, 'Spotify', 'abc123'],
  ])('accepts %s', (url, source, id) => {
    expect(parsePlaylistUrl(url)).toEqual({ source, id });
  });

  it.each([
    'http://www.youtube.com/playlist?list=PL1',
    'http://open.spotify.com/playlist/abc',
    'www.youtube.com/playlist?list=PL1',
    'https://evil.test/?list=PL1',
    'https://www.youtube.com.evil.test/playlist?list=PL1',
    'https://www.youtube.com@evil.test/playlist?list=PL1',
    'https://user:pw@www.youtube.com/playlist?list=PL1',
    'https://www.youtube.com:8443/playlist?list=PL1',
    'https://evil.test/https://open.spotify.com/playlist/abc',
    'http://music.youtube.com/playlist?list=PL1',
    'https://music.youtube.com.evil.test/playlist?list=PL1',
    'https://evilmusic.youtube.com/playlist?list=PL1',
    'https://music.youtube.com/watch?v=aaaaaaaaaaa',
    'https://www.youtube.com/watch?v=aaaaaaaaaaa',
    'https://www.youtube.com/playlist#?list=PL1',
    'https://open.spotify.com/track/abc',
    'https://open.spotify.com/album/abc',
    'some words',
  ])('refuses %s', async (url) => {
    const res = await doPlaylist({ url });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(/https YouTube or Spotify playlist URL/);
    expect(youtube).not.toHaveBeenCalled();
    expect(spotify).not.toHaveBeenCalled();
  });

  it.each([
    ['no url', {}, 'url is required'],
    ['a blank url', { url: ' ' }, 'url is required'],
    ['a url that is not text', { url: 1 }, /string/],
    ['an unknown field', { url: YT_URL, creatorId: 'x' }, /creatorId/],
  ])('refuses %s', async (_name, body, message) => {
    const res = await doPlaylist(body);
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(message);
    expect(youtube).not.toHaveBeenCalled();
  });
});

describe('POST /queue/playlist', () => {
  it('reports a list YouTube will not show, such as a radio mix', async () => {
    youtube.mockResolvedValue(null);
    const res = await doPlaylist({ url: 'https://music.youtube.com/playlist?list=RDaaaaaaaaaaa' });
    expect(res.status).toBe(404);
    expect((await res.json()).message).toMatch(/^Could not load this YouTube playlist/);
  });

  it("adds the tracks to the key's own room, in playlist order after the queue", async () => {
    tracks[2].createdAt = new Date(Date.now() + 60_000); // queued "later" than now
    const res = await doPlaylist();
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      added: 2,
      skipped: NONE_SKIPPED,
      totalFound: 2,
      queueLength: 4,
      titles: ['Video d', 'Video e'],
    });
    const order = unplayed().sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    expect(order.map((t) => t.extractedId)).toEqual(['b', 'c', 'd', 'e'].map(vid));
    expect(new Set(order.map((t) => t.createdAt.getTime())).size).toBe(4);
    expect(order[3]).toMatchObject({
      userId: ROOM,
      addedById: ROOM,
      isPublic: true,
      type: 'Youtube',
      url: `https://www.youtube.com/watch?v=${vid('e')}`,
    });
    expect(row!.stateVersion).toBe(11);
    expect(audit).toEqual([
      { keyId: apiKeyRecord.id, userId: ROOM, action: 'playlist:add', streamId: null },
    ]);
  });

  it('skips blocked videos, ones already queued and repeats', async () => {
    blocked = [vid('d')];
    // `a` has been played, so it may be queued again.
    youtube.mockResolvedValue(ytPlaylist(['d', 'b', 'e', 'e', 'a']));
    expect(await (await doPlaylist()).json()).toMatchObject({
      added: 2,
      skipped: { ...NONE_SKIPPED, blocked: 1, duplicate: 2 },
      totalFound: 5,
      titles: ['Video e', 'Video a'],
    });
  });

  it('changes nothing when every track is skipped', async () => {
    youtube.mockResolvedValue(ytPlaylist(['b', 'c']));
    const res = await doPlaylist();
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ added: 0, queueLength: 2, titles: [] });
    expect(row!.stateVersion).toBe(10);
    expect(audit).toEqual([]);
  });

  it('adds only what fits', async () => {
    tracks = Array.from({ length: 197 }, (_, i) => track(`q${i}`));
    youtube.mockResolvedValue(ytPlaylist(['q0', ...range(9)]));
    expect(await (await doPlaylist()).json()).toMatchObject({
      added: 3,
      skipped: { ...NONE_SKIPPED, duplicate: 1, queueFull: 6 },
      queueLength: 200,
      titles: ['Video n0', 'Video n1', 'Video n2'],
    });
    expect(unplayed()).toHaveLength(200);
  });

  it('keeps to the cap and adds no duplicates when requests overlap', async () => {
    tracks = Array.from({ length: 190 }, (_, i) => track(`q${i}`));
    youtube
      .mockResolvedValueOnce(ytPlaylist(range(8)))
      .mockResolvedValueOnce(ytPlaylist(range(16)))
      .mockResolvedValueOnce(ytPlaylist(range(30)));
    const responses = await Promise.all([doPlaylist(), doPlaylist(), doPlaylist()]);
    expect(responses.map((r) => r.status)).toEqual([201, 201, 400]);
    expect(await responses[1].json()).toMatchObject({
      added: 2,
      skipped: { duplicate: 8, queueFull: 6 },
    });
    expect(unplayed()).toHaveLength(200);
    expect(new Set(unplayed().map((t) => t.extractedId)).size).toBe(200);
  });

  it('does not load the playlist when the queue is already full', async () => {
    tracks = Array.from({ length: 200 }, (_, i) => track(`q${i}`));
    const res = await doPlaylist();
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(/Queue is full/);
    expect(youtube).not.toHaveBeenCalled();
  });

  it('refuses an owner who is no longer a creator', async () => {
    role = 'MEMBER';
    expect((await doPlaylist()).status).toBe(403);
    expect(unplayed()).toHaveLength(2);
  });

  it('takes 50 tracks, or AGENT_PLAYLIST_MAX_TRACKS', async () => {
    youtube.mockResolvedValue(ytPlaylist(range(80)));
    expect(await (await doPlaylist()).json()).toMatchObject({ added: 50, totalFound: 80 });

    tracks = [];
    process.env.AGENT_PLAYLIST_MAX_TRACKS = '3';
    expect(await (await doPlaylist()).json()).toMatchObject({ added: 3, totalFound: 80 });
  });

  it('counts entries that are not videos as unresolved', async () => {
    const list = ytPlaylist(['d']);
    list.videos.push({ ...list.videos[0], id: 'not-a-video-id' });
    youtube.mockResolvedValue(list);
    expect(await (await doPlaylist()).json()).toMatchObject({
      added: 1,
      skipped: { unresolved: 1 },
    });
  });

  it('returns 404 for a playlist that cannot be loaded', async () => {
    youtube.mockResolvedValue(null);
    expect((await doPlaylist()).status).toBe(404);
    spotify.mockResolvedValue({ title: null, tracks: [], total: 0, error: 'Spotify says no' });
    const res = await doPlaylist({ url: SPOTIFY_URL });
    expect(res.status).toBe(404);
    expect((await res.json()).message).toBe('Spotify says no');
  });

  it('gives up on a playlist that never loads', async () => {
    jest.useFakeTimers();
    youtube.mockReturnValue(new Promise(() => {}));
    const pending = doPlaylist();
    await jest.advanceTimersByTimeAsync(20_000);
    expect((await pending).status).toBe(503);
    expect(unplayed()).toHaveLength(2);
  });

  it('logs counts, never the link, key or titles', async () => {
    await doPlaylist();
    youtube.mockRejectedValue(new Error('InnerTube browse failed: 500'));
    expect((await doPlaylist()).status).toBe(500);
    const logged = JSON.stringify(
      [logger.info, logger.warn, logger.error].map((fn) => (fn as jest.Mock).mock.calls),
    );
    expect(logged).toContain('"added":2');
    for (const secret of ['PLsecret123', 'list=', 'Video d', 'Secret list', key]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe('POST /queue/playlist with Spotify', () => {
  const answer = (names: string[], total = names.length) =>
    spotify.mockResolvedValue({
      title: 'S',
      tracks: names.map(spotifyItem),
      total,
      error: null,
    });

  it('finds each track on YouTube', async () => {
    answer(['d-song', 'e-song']);
    search.mockResolvedValueOnce({ id: null, thumbnail: '' });
    expect(await (await doPlaylist({ url: SPOTIFY_URL })).json()).toEqual({
      added: 1,
      skipped: { ...NONE_SKIPPED, unresolved: 1 },
      totalFound: 2,
      queueLength: 3,
      titles: ['e-song by X, Y'],
    });
    expect(search.mock.calls).toEqual([['d-song X, Y'], ['e-song X, Y']]);
    expect(unplayed().at(-1)).toMatchObject({ type: 'Spotify', extractedId: vid('e') });
  });

  it('searches for at most 50, 5 at a time', async () => {
    answer(range(60), 300);
    let running = 0;
    let most = 0;
    search.mockImplementation(async (query: string) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setImmediate(resolve));
      running--;
      return { id: vid(query.split(' ')[0]), thumbnail: '' };
    });
    expect(await (await doPlaylist({ url: SPOTIFY_URL })).json()).toMatchObject({
      added: 50,
      totalFound: 300,
    });
    expect(spotify).toHaveBeenCalledWith('abc123', undefined, { maxTracks: 50 });
    expect(search).toHaveBeenCalledTimes(50);
    expect(most).toBe(5);
  });

  it('never takes more than AGENT_PLAYLIST_MAX_TRACKS', async () => {
    process.env.AGENT_PLAYLIST_MAX_TRACKS = '2';
    answer(['d-song', 'e-song', 'f-song']);
    expect(await (await doPlaylist({ url: SPOTIFY_URL })).json()).toMatchObject({ added: 2 });
  });

  it('keeps what it found when time runs out, and stops searching', async () => {
    jest.useFakeTimers();
    answer(['d-song', ...range(20)]);
    search.mockReturnValue(new Promise(() => {}));
    search.mockResolvedValueOnce({ id: vid('d'), thumbnail: '' });
    const pending = doPlaylist({ url: SPOTIFY_URL });
    await jest.advanceTimersByTimeAsync(20_000);
    const res = await pending;
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ added: 1, skipped: { unresolved: 20 } });
    expect(search).toHaveBeenCalledTimes(6);
  });
});

describe('DELETE /queue', () => {
  it("removes only this room's unplayed tracks", async () => {
    const res = await doClear();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: 2 });
    expect(tracks.map((t) => t.id)).toEqual(['a', 'x']);
    expect(row).toEqual({ streamId: 'a', isPaused: true, stateVersion: 11 });
    expect(audit).toEqual([
      { keyId: apiKeyRecord.id, userId: ROOM, action: 'queue:clear', streamId: null },
    ]);
  });

  it('keeps the current track even when it is still marked unplayed', async () => {
    tracks[0].played = false;
    expect(await (await doClear()).json()).toEqual({ removed: 2 });
    expect(tracks.map((t) => t.id)).toEqual(['a', 'x']);
  });

  it('changes nothing the second time', async () => {
    await doClear();
    expect(await (await doClear()).json()).toEqual({ removed: 0 });
    expect(row!.stateVersion).toBe(11);
    expect(audit).toHaveLength(1);
  });

  it('works in a room that never played', async () => {
    row = null;
    expect(await (await doClear()).json()).toEqual({ removed: 2 });
  });
});

describe('POST /stop', () => {
  it('ends the current track, empties the queue and tells web viewers', async () => {
    const res = await doStop();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      version: 11,
      current: null,
      isPaused: false,
      shuffle: false,
      queueLength: 0,
      next: [],
      removed: 2,
    });
    expect(tracks.map((t) => t.id)).toEqual(['a', 'x']);
    expect(tracks[0]).toMatchObject({ played: true, isLive: false, endedAt: expect.any(Date) });
    expect(tracks[0].playedTs).toBeUndefined(); // it was already marked as played
    expect(row).toMatchObject({ streamId: null, isPaused: false, stateVersion: 11 });
    expect(audit).toEqual([
      { keyId: apiKeyRecord.id, userId: ROOM, action: 'stop', streamId: 'a' },
    ]);
    expect((broadcastToStream as jest.Mock).mock.calls).toEqual([
      [ROOM, expect.objectContaining({ type: 'sync', stream: { id: null }, isPaused: true })],
    ]);
  });

  it('ends a current track still marked unplayed instead of deleting it', async () => {
    tracks[0].played = false;
    expect(await (await doStop()).json()).toMatchObject({ current: null, removed: 2 });
    expect(tracks[0]).toMatchObject({ id: 'a', played: true, playedTs: expect.any(Date) });
  });

  it('changes nothing the second time', async () => {
    await doStop();
    const res = await doStop({});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ version: 11, current: null, removed: 0 });
    expect(row!.stateVersion).toBe(11);
    expect(audit).toHaveLength(1);
    expect(broadcastToStream).toHaveBeenCalledTimes(1);
  });

  it('empties the queue of a room with nothing playing', async () => {
    row!.streamId = null;
    expect(await (await doStop()).json()).toMatchObject({ current: null, removed: 2 });
    expect(row!.stateVersion).toBe(11);
    expect(audit).toMatchObject([{ action: 'stop', streamId: null }]);
    expect(broadcastToStream).not.toHaveBeenCalled();
  });

  it('leaves a room that never played without a state row', async () => {
    row = null;
    tracks = [];
    expect(await (await doStop()).json()).toMatchObject({ version: 0, current: null });
    expect(row).toBeNull();
    expect(audit).toEqual([]);
  });

  it('refuses unknown fields', async () => {
    expect((await doStop({ fromStreamId: 'a' })).status).toBe(400);
    expect(row!.streamId).toBe('a');
  });
});
