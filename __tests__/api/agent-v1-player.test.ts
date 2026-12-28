/** @jest-environment node */
import { getServerSession } from 'next-auth';
import { NextRequest } from 'next/server';
import { DELETE as removeTrack } from '@/app/api/agent/v1/queue/[id]/route';
import { POST as addToQueue } from '@/app/api/agent/v1/queue/route';
import { POST as skip } from '@/app/api/agent/v1/skip/route';
import { POST as playback } from '@/app/api/agent/v1/playback/route';
import { POST as shuffleRoute } from '@/app/api/agent/v1/shuffle/route';
import { GET as listQueue } from '@/app/api/agent/v1/queue/route';
import { GET as nowPlaying } from '@/app/api/agent/v1/now-playing/route';
import { POST as stop } from '@/app/api/agent/v1/stop/route';
import { PATCH as webShuffle } from '@/app/api/streams/shuffle/route';
import { GET as playerState } from '@/app/api/agent/v1/player-state/route';
import { POST as advance } from '@/app/api/agent/v1/player/advance/route';
import { GET as webNext } from '@/app/api/streams/next/route';
import { getPlayerState } from '@/app/lib/roomState';
import { API_KEY_SCOPES, generateApiKey } from '@/app/lib/apiKeyCrypto';
import { prismaClient } from '@/app/lib/db';
import { getStreamRole } from '@/app/lib/getSessionRole';
import { notifyRoomChanged } from '@/app/lib/roomState';
import { broadcastToStream } from '@/app/lib/sseManager';

jest.mock('next-auth', () => ({ getServerSession: jest.fn() }));
jest.mock('@/app/lib/auth', () => ({ authOptions: {} }));
jest.mock('@/app/lib/getSessionRole', () => ({ getStreamRole: jest.fn() }));
jest.mock('@/app/lib/broadcastEvent', () => ({ broadcastEvent: jest.fn() }));
jest.mock('@/app/lib/sseManager', () => ({ broadcastToStream: jest.fn() }));
jest.mock('@/lib/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('@/app/lib/playlistResolve', () => ({
  containsTrackLink: () => true,
  resolveMixedTrackLines: async () => [
    { title: 'New', type: 'Youtube', url: 'u', extractedId: 'v-new', thumbnail: 't' },
  ],
}));
jest.mock('@/app/lib/db', () => ({ prismaClient: {} }));

const ROOM = 'echo-user';
const { key, keyHash } = generateApiKey();

type Track = {
  id: string;
  userId: string;
  title: string;
  extractedId: string;
  played: boolean;
  votes: number;
  createdAt: number;
  [column: string]: unknown;
};
type Row = {
  streamId: string | null;
  isPaused: boolean;
  currentTime: number;
  updatedAt: Date;
  stateVersion: number;
  shuffle?: boolean;
  mode?: string;
};

// A tiny in-memory stand-in for the tables these routes use. Transactions run
// one at a time, which is what the room lock gives us in Postgres.
let tracks: Track[];
let row: Row | null;
let blocked: string[];
let audit: Record<string, unknown>[];
let apiKeyRecord: Record<string, unknown>;
let roomLocked: boolean;
let keyCount = 0;

/* eslint-disable @typescript-eslint/no-explicit-any */
function installFakeDb() {
  const matches = (t: Track, where: Record<string, unknown>) =>
    Object.entries(where).every(([column, value]) => t[column] === value);
  const saveRow = (data: any) => {
    const { stateVersion, ...rest } = data;
    const version = row!.stateVersion + (stateVersion?.increment ?? 0);
    row = { ...row!, updatedAt: new Date(), ...rest, stateVersion: version };
  };
  roomLocked = false;
  let queue: Promise<unknown> = Promise.resolve();

  const db: any = {
    $transaction: (run: any) => {
      const result = queue.then(() => {
        roomLocked = false;
        return run(db);
      });
      queue = result.catch(() => {});
      return result;
    },
    $queryRaw: async (sql: TemplateStringsArray) => {
      if (sql.join('').includes('FOR UPDATE')) roomLocked = true;
      return [];
    },
    $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
      if (!row || values.at(-1) !== ROOM) return 0;
      if (sql.join('').includes('"shuffle" =')) row.shuffle = values[0] as boolean;
      row.stateVersion++;
      return 1;
    },
    apiKey: { findUnique: async () => apiKeyRecord, update: async () => ({}) },
    agentAuditLog: { create: async ({ data }: any) => audit.push(data) },
    user: {
      findUnique: async () => ({ platformRole: 'CREATOR', isPublic: true, isBanned: false }),
    },
    blockedVideo: {
      findUnique: async () => null,
      findMany: async ({ where }: any) =>
        blocked.filter((id) => where.videoId.in.includes(id)).map((videoId) => ({ videoId })),
    },
    currentStream: {
      findUnique: async () => {
        if (!row) return null;
        const id = row.streamId;
        return { ...row, stream: tracks.find((t) => t.id === id) ?? null };
      },
      createMany: async () => {
        row ??= {
          streamId: null,
          isPaused: false,
          currentTime: 0,
          stateVersion: 1,
          updatedAt: new Date(),
        };
      },
      update: async ({ data }: any) => saveRow(data),
      upsert: async ({ update, create }: any) => {
        if (row) saveRow(update);
        else {
          row = {
            isPaused: false,
            currentTime: 0,
            stateVersion: 1,
            updatedAt: new Date(),
            ...create,
          };
        }
      },
    },
    stream: {
      count: async ({ where }: any) => tracks.filter((t) => matches(t, where)).length,
      findFirst: async ({ where }: any) => tracks.find((t) => matches(t, where)) ?? null,
      findMany: async ({ where, take = Infinity, skip: offset = 0 }: any) =>
        tracks
          .filter((t) => matches(t, where))
          .sort((a, b) => b.votes - a.votes || a.createdAt - b.createdAt)
          .slice(offset, offset + take)
          .map((t) => ({ ...t, _count: { upvotes: t.votes } })),
      create: async ({ data }: any) => {
        const created = { id: 'new', votes: 0, createdAt: 99, played: false, ...data };
        tracks.push(created);
        return created;
      },
      update: async ({ where, data }: any) =>
        Object.assign(tracks.find((t) => matches(t, where))!, data),
      updateMany: async ({ where, data }: any) => {
        const found = tracks.filter((t) => matches(t, where));
        found.forEach((t) => Object.assign(t, data));
        return { count: found.length };
      },
      deleteMany: async ({ where }: any) => {
        const before = tracks.length;
        tracks = tracks.filter((t) => !matches(t, where));
        return { count: before - tracks.length };
      },
    },
  };
  Object.assign(prismaClient, db);
}
/* eslint-enable @typescript-eslint/no-explicit-any */

function track(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id,
    userId: ROOM,
    title: `Title ${id}`,
    type: 'Youtube',
    url: `url-${id}`,
    extractedId: `v-${id}`,
    smallImg: `img-${id}`,
    played: false,
    votes: 0,
    createdAt: id.charCodeAt(0),
    ...overrides,
  };
}

function setScopes(scopes: string[]) {
  apiKeyRecord = {
    id: `player-key-${++keyCount}`,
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
const doSkip = (body?: unknown) => skip(request('skip', 'POST', body));
const doAdvance = (body: unknown) => advance(request('player/advance', 'POST', body));
const doPlayback = (body: unknown) => playback(request('playback', 'POST', body));
const doShuffle = (body?: unknown) => shuffleRoute(request('shuffle', 'POST', body));
const doState = (query = '') => playerState(request(`player-state${query}`, 'GET'));
const doRemove = (id: string) =>
  removeTrack(request(`queue/${id}`, 'DELETE'), { params: Promise.resolve({ id }) });

/** Track `a` is playing; `b` then `c` are queued. */
beforeEach(() => {
  jest.clearAllMocks();
  (getStreamRole as jest.Mock).mockResolvedValue('OWNER');
  tracks = [track('a', { played: true }), track('b'), track('c')];
  row = {
    streamId: 'a',
    isPaused: false,
    currentTime: 0,
    updatedAt: new Date(),
    stateVersion: 10,
  };
  blocked = [];
  audit = [];
  installFakeDb();
  setScopes([...API_KEY_SCOPES]);
});

describe('scopes', () => {
  it.each([
    ['queue:remove', () => doRemove('b')],
    ['playback:control', () => doSkip()],
    ['playback:control', () => doPlayback({ action: 'pause' })],
    ['playback:control', () => doShuffle()],
    ['player:state', () => doState()],
    ['player:state', () => doAdvance({ finishedStreamId: 'a' })],
  ])('requires %s', async (scope, call) => {
    setScopes(API_KEY_SCOPES.filter((s) => s !== scope));
    expect((await call()).status).toBe(403);
    expect(row).toMatchObject({ streamId: 'a', stateVersion: 10 });
    expect(audit).toEqual([]);

    setScopes([scope]);
    expect((await call()).status).toBeLessThan(300);
  });
});

describe('DELETE /queue/{id}', () => {
  it('removes an unplayed track, bumps the version and audits it', async () => {
    expect((await doRemove('b')).status).toBe(204);
    expect(tracks.map((t) => t.id)).toEqual(['a', 'c']);
    expect(row!.stateVersion).toBe(11);
    expect(audit).toEqual([
      { keyId: apiKeyRecord.id, userId: ROOM, action: 'queue:remove', streamId: 'b' },
    ]);
  });

  it.each([
    ['in another room', 'x'],
    ['already played', 'a'],
    ['unknown', 'nope'],
  ])('returns 404 for a track that is %s', async (_name, id) => {
    tracks.push(track('x', { userId: 'someone-else' }));
    expect((await doRemove(id)).status).toBe(404);
    expect(tracks).toHaveLength(4);
    expect(row!.stateVersion).toBe(10);
    expect(audit).toEqual([]);
  });
});

describe('POST /skip', () => {
  it('moves to the top track and returns the new state', async () => {
    tracks[2].votes = 5;
    row!.isPaused = true;
    const res = await doSkip();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      version: 11,
      current: {
        id: 'c',
        extractedId: 'v-c',
        title: 'Title c',
        thumbnail: 'img-c',
        type: 'Youtube',
      },
      isPaused: false,
      shuffle: false,
      queueLength: 1,
      next: [{ id: 'b', extractedId: 'v-b', title: 'Title b' }],
    });
    expect(tracks.find((t) => t.id === 'c')).toMatchObject({ played: true, isLive: true });
    expect(tracks.find((t) => t.id === 'a')).toMatchObject({ played: true, isLive: false });
    expect(audit).toEqual([
      { keyId: apiKeyRecord.id, userId: ROOM, action: 'skip', streamId: 'a' },
    ]);
  });

  it('advances once when the same skip is sent twice at the same time', async () => {
    const results = await Promise.all([
      doSkip({ fromStreamId: 'a' }),
      doSkip({ fromStreamId: 'a' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const conflict = await results.find((r) => r.status === 409)!.json();
    expect(conflict).toMatchObject({ message: expect.any(String), current: { id: 'b' } });
    expect(row).toMatchObject({ streamId: 'b', stateVersion: 11 });
    expect(audit).toHaveLength(1);
  });

  it('locks the room before reading the current track', async () => {
    const reads: boolean[] = [];
    const read = prismaClient.currentStream.findUnique;
    Object.assign(prismaClient.currentStream, {
      findUnique: (args: never) => {
        reads.push(roomLocked);
        return read(args);
      },
    });
    await doSkip();
    expect(reads[0]).toBe(true);
  });

  it('skips blocked tracks', async () => {
    blocked = ['v-b'];
    expect((await (await doSkip()).json()).current.id).toBe('c');
  });

  it('clears the current track when the queue is empty', async () => {
    tracks = [track('a', { played: true })];
    const res = await doSkip();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ version: 11, current: null, queueLength: 0 });
    expect(row!.streamId).toBeNull();
  });

  it('changes nothing in an idle room with an empty queue', async () => {
    tracks = [];
    row!.streamId = null;
    expect((await (await doSkip()).json()).current).toBeNull();
    expect(row!.stateVersion).toBe(10);
    expect(audit).toEqual([]);
  });

  it('rejects a misspelt guard instead of skipping unguarded', async () => {
    expect((await doSkip({ fromStreamID: 'a' })).status).toBe(400);
    expect(row!.streamId).toBe('a');
  });
});

describe('POST /player/advance', () => {
  it('advances once however often the finish is reported', async () => {
    const first = await doAdvance({ finishedStreamId: 'a' });
    const second = await doAdvance({ finishedStreamId: 'a' });
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await second.json()).toEqual(await first.json());
    expect(row).toMatchObject({ streamId: 'b', stateVersion: 11 });
    expect(audit).toEqual([
      { keyId: apiKeyRecord.id, userId: ROOM, action: 'player:advance', streamId: 'a' },
    ]);
  });

  it('starts an idle room with null, once', async () => {
    row = null; // never played before
    await doAdvance({ finishedStreamId: null });
    await doAdvance({ finishedStreamId: null });
    expect(row).toMatchObject({ streamId: 'b' });
    expect(audit).toHaveLength(1);
  });

  it('requires finishedStreamId', async () => {
    const res = await doAdvance({});
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe('finishedStreamId is required');
  });
});

describe('POST /playback', () => {
  it('pauses at the current position, then resumes from it', async () => {
    row!.currentTime = 5;
    row!.updatedAt = new Date(Date.now() - 30_000);

    expect(await (await doPlayback({ action: 'pause' })).json()).toMatchObject({
      isPaused: true,
      version: 11,
    });
    expect(row!.currentTime).toBeCloseTo(35, 0);
    const pausedAt = row!.currentTime;

    row!.updatedAt = new Date(Date.now() - 60_000);
    await doPlayback({ action: 'resume' });
    expect(row).toMatchObject({ isPaused: false, currentTime: pausedAt, stateVersion: 12 });
    expect(Date.now() - row!.updatedAt.getTime()).toBeLessThan(5000);

    expect(audit.map((a) => a.action)).toEqual(['playback:pause', 'playback:resume']);
    expect(broadcastToStream).toHaveBeenCalledTimes(2);
  });

  it('does nothing when already in that state', async () => {
    expect((await doPlayback({ action: 'resume' })).status).toBe(200);
    expect(row!.stateVersion).toBe(10);
    expect(audit).toEqual([]);
  });

  it('returns 409 when nothing is playing, and 400 for an unknown action', async () => {
    expect((await doPlayback({ action: 'stop' })).status).toBe(400);
    row!.streamId = null;
    expect((await doPlayback({ action: 'pause' })).status).toBe(409);
  });
});

describe('GET /player-state', () => {
  it('answers briefly, without reading the queue, when the version matches', async () => {
    const readQueue = jest.spyOn(prismaClient.stream, 'findMany');
    const res = await doState('?sinceVersion=10');
    expect(await res.json()).toEqual({ version: 10, unchanged: true });
    expect(readQueue).not.toHaveBeenCalled();
  });

  it.each(['?sinceVersion=9', '?sinceVersion=11', ''])(
    'sends the full state for "%s"',
    async (q) => {
      expect(await (await doState(q)).json()).toMatchObject({ version: 10, current: { id: 'a' } });
    },
  );

  it('never calls a room without a state row unchanged', async () => {
    row = null;
    expect(await (await doState('?sinceVersion=0')).json()).toMatchObject({
      version: 0,
      current: null,
      queueLength: 2,
    });
  });

  it('previews at most 5 playable tracks', async () => {
    tracks = 'bcdefgh'.split('').map((id) => track(id));
    blocked = ['v-b'];
    const state = await (await doState()).json();
    expect(state.next.map((t: { id: string }) => t.id)).toEqual(['c', 'd', 'e', 'f', 'g']);
    expect(state.queueLength).toBe(7);
  });

  it('rejects an invalid sinceVersion', async () => {
    expect((await doState('?sinceVersion=abc')).status).toBe(400);
  });
});

describe('POST /shuffle', () => {
  it('turns shuffle on and off, and toggles it without a body', async () => {
    const { updatedAt } = row!;
    const settings = [];
    for (const body of [{ enabled: true }, undefined, {}, { enabled: false }]) {
      const res = await doShuffle(body);
      expect(res.status).toBe(200);
      settings.push(await res.json());
    }
    expect(settings.map((s) => s.shuffle)).toEqual([true, false, true, false]);
    expect(settings[0]).toEqual({ shuffle: true });
    // Viewers use updatedAt as the playback clock.
    expect(row).toMatchObject({ stateVersion: 14, updatedAt, streamId: 'a' });
    expect(audit).toHaveLength(4);
    expect(audit[0]).toEqual({
      keyId: apiKeyRecord.id,
      userId: ROOM,
      action: 'shuffle:set',
      streamId: null,
    });
    expect(broadcastToStream).toHaveBeenNthCalledWith(1, ROOM, {
      type: 'shuffle_changed',
      shuffle: true,
    });
  });

  it('changes nothing when it is already set that way', async () => {
    expect(await (await doShuffle({ enabled: false })).json()).toEqual({ shuffle: false });
    expect(row!.stateVersion).toBe(10);
    expect(audit).toEqual([]);
    expect(broadcastToStream).not.toHaveBeenCalled();
  });

  it('works in a room that has never played, which needs a row only to turn it on', async () => {
    row = null;
    await doShuffle({ enabled: false });
    expect(row).toBeNull();
    await doShuffle();
    expect(row).toMatchObject({ shuffle: true, streamId: null });
  });

  it.each([{ enabled: 'yes' }, { enable: true }])('rejects %j', async (body) => {
    expect((await doShuffle(body)).status).toBe(400);
    expect(row!.stateVersion).toBe(10);
  });
});

describe('while shuffle is on', () => {
  beforeEach(() => {
    row!.shuffle = true;
    tracks = [track('a', { played: true }), ...'bcde'.split('').map((id) => track(id))];
    tracks.push(track('x', { userId: 'someone-else' }));
  });

  it('can pick any waiting track of this room that is not blocked, ignoring votes', async () => {
    blocked = ['v-c'];
    tracks[1].votes = 9;
    const picks: Record<string, number> = {};
    for (let i = 0; i < 300; i++) {
      row!.streamId = `current-${i}`;
      const [next] = (await getPlayerState(ROOM)).next;
      picks[next.id] = (picks[next.id] ?? 0) + 1;
    }
    expect(Object.keys(picks).sort()).toEqual(['b', 'd', 'e']);
    expect(Math.min(...Object.values(picks))).toBeGreaterThan(70); // about 100 each
  });

  it('plays every track once, each as announced, then stops', async () => {
    const played = [];
    let current = 'a';
    let announced = (await (await doState()).json()).next;
    for (;;) {
      const state = await (await doAdvance({ finishedStreamId: current })).json();
      if (!state.current) break;
      current = state.current.id;
      expect(announced).toEqual([
        { id: current, extractedId: `v-${current}`, title: `Title ${current}` },
      ]);
      announced = state.next;
      played.push(current);
    }
    expect(announced).toEqual([]);
    expect(played.sort()).toEqual(['b', 'c', 'd', 'e']);
    expect(row).toMatchObject({ shuffle: true, streamId: null });
  });

  it('picks nothing when everything is blocked', async () => {
    blocked = ['v-b', 'v-c', 'v-d', 'v-e'];
    expect((await (await doSkip()).json()).current).toBeNull();
  });

  it('keeps its pick when other tracks are removed, and replaces a removed one', async () => {
    const next = async () => (await getPlayerState(ROOM)).next[0].id;
    const pick = await next();
    const others = tracks.filter((t) => t.userId === ROOM && !t.played && t.id !== pick);
    tracks = tracks.filter((t) => t !== others[0]);
    expect(await next()).toBe(pick);
    tracks = tracks.filter((t) => t.id !== pick);
    expect(others.slice(1).map((t) => t.id)).toContain(await next());
  });

  it('says so, and shows only the next track', async () => {
    const state = await (await doState()).json();
    expect(state).toMatchObject({ shuffle: true, queueLength: 4 });
    expect(state.next).toHaveLength(1);
    const queue = await (await listQueue(request('queue', 'GET'))).json();
    expect(queue.shuffle).toBe(true);
    expect(queue.queue).toHaveLength(4);
    expect(await (await nowPlaying(request('now-playing', 'GET'))).json()).toMatchObject({
      shuffle: true,
      nowPlaying: { id: 'a' },
    });
  });

  it('stays on after /stop', async () => {
    expect(await (await stop(request('stop', 'POST'))).json()).toMatchObject({
      shuffle: true,
      queueLength: 0,
    });
  });

  it('skips once when the web asks twice at the same time', async () => {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 'owner' } });
    const next = () => webNext(new NextRequest(`http://localhost/x?creatorId=${ROOM}`));
    const results = await Promise.all([next(), next()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(tracks.filter((t) => t.played)).toHaveLength(2);
  });
});

describe('PATCH /api/streams/shuffle', () => {
  let user = 0;
  const change = (body: unknown = { creatorId: ROOM, enabled: true }) =>
    webShuffle(
      new NextRequest('http://localhost/api/streams/shuffle', {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    );
  beforeEach(() => {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: `web-${++user}` } });
  });

  // The same rule as for skipping: jam members share playback control.
  it.each([
    ['OWNER', 'BROADCAST', 200],
    ['CREATOR', 'BROADCAST', 200],
    ['MODERATOR', 'BROADCAST', 200],
    ['MEMBER', 'BROADCAST', 403],
    ['MEMBER', 'JAM', 200],
    ['GUEST', 'JAM', 403],
    ['BANNED', 'JAM', 403],
  ])('answers a %s in a %s room with %i', async (role, mode, status) => {
    (getStreamRole as jest.Mock).mockResolvedValue(role);
    row!.mode = mode;
    const res = await change();
    expect(res.status).toBe(status);
    expect(row!.shuffle ?? false).toBe(status === 200);
    expect(row!.stateVersion).toBe(status === 200 ? 11 : 10);
    expect(audit).toEqual([]);
  });

  it('needs a session and a valid body', async () => {
    expect((await change({ creatorId: ROOM })).status).toBe(400);
    (getServerSession as jest.Mock).mockResolvedValue(null);
    expect((await change()).status).toBe(401);
    expect(row!.stateVersion).toBe(10);
  });

  it('is rate limited', async () => {
    for (let i = 0; i < 20; i++) expect((await change()).status).toBe(200);
    expect((await change()).status).toBe(429);
  });
});

describe('other changes to the room', () => {
  it('bumps the version and audits a queue add', async () => {
    const res = await addToQueue(request('queue', 'POST', { query: 'x' }));
    expect(res.status).toBe(201);
    expect(row!.stateVersion).toBe(11);
    expect(audit).toEqual([
      { keyId: apiKeyRecord.id, userId: ROOM, action: 'queue:add', streamId: 'new' },
    ]);
  });

  it('bumps the version without moving the playback clock', async () => {
    const { updatedAt } = row!;
    await notifyRoomChanged(ROOM);
    expect(row).toMatchObject({ stateVersion: 11, updatedAt });
  });

  describe('web player skip', () => {
    const doWebNext = (query: string) =>
      webNext(new NextRequest(`http://localhost/api/streams/next?creatorId=${ROOM}${query}`));
    beforeEach(() => {
      (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 'owner' } });
    });

    it('does not advance again after echo-player already has', async () => {
      await doAdvance({ finishedStreamId: 'a' });
      expect((await doWebNext('&fromStreamId=a')).status).toBe(409);
      expect(row).toMatchObject({ streamId: 'b', stateVersion: 11 });
      expect(tracks.find((t) => t.id === 'c')!.played).toBe(false);
    });

    it('makes echo-player’s later report a no-op', async () => {
      expect((await doWebNext('&fromStreamId=a')).status).toBe(200);
      await doAdvance({ finishedStreamId: 'a' });
      expect(row).toMatchObject({ streamId: 'b', stateVersion: 11 });
    });

    it('still works without fromStreamId', async () => {
      expect((await doWebNext('')).status).toBe(200);
      expect(row!.streamId).toBe('b');
    });
  });
});
