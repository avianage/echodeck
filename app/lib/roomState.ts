import { createHash } from 'node:crypto';
import type { Prisma, Stream } from '@prisma/client';
import { prismaClient } from '@/app/lib/db';
import { writeAgentAudit } from '@/app/lib/agentAudit';
import type { AgentPlayerState } from '@/app/lib/agentSchemas';
import { AGENT_TRACK_SELECT, toAgentTrack } from '@/app/lib/agentTracks';
import { broadcastToStream } from '@/app/lib/sseManager';
import { logger } from '@/lib/logger';

type Tx = Prisma.TransactionClient;

const PLAY_ORDER = [
  { upvotes: { _count: 'desc' } },
  { createdAt: 'asc' },
] satisfies Prisma.StreamOrderByWithRelationInput[];
const CANDIDATE_BATCH_SIZE = 20;
const NEXT_PREVIEW_LENGTH = 5;

/**
 * Makes transactions on one room take turns, by locking its user row. Take it
 * first in the transaction, so that lock order is the same everywhere.
 */
export async function lockRoom(tx: Tx, roomId: string) {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${roomId} FOR UPDATE`;
}

/**
 * Tells pollers that the room changed. Call in the same transaction as the
 * change, or after it.
 *
 * Raw SQL on purpose: a Prisma update would also refresh `updatedAt`, which
 * viewers use as the playback clock, making their position jump back. Does
 * nothing if the room has no CurrentStream row; such rooms are never reported
 * as unchanged, and creating the row here would fix the session's `mode` early.
 */
export async function bumpStateVersion(tx: Tx, roomId: string) {
  await tx.$executeRaw`UPDATE "CurrentStream" SET "stateVersion" = "stateVersion" + 1 WHERE "userId" = ${roomId}`;
}

/** bumpStateVersion for web routes: the change is already saved, so a failure is only logged. */
export async function notifyRoomChanged(roomId: string) {
  try {
    await bumpStateVersion(prismaClient, roomId);
  } catch (err) {
    logger.error({ err, roomId }, 'Failed to bump room state version');
  }
}

/** Which of these videos are on the blocklist. */
export async function blockedIds(tx: Tx, videoIds: string[]): Promise<Set<string>> {
  const blocked = await tx.blockedVideo.findMany({
    where: { videoId: { in: videoIds } },
    select: { videoId: true },
  });
  return new Set(blocked.map((b) => b.videoId));
}

/** Whether the room plays its queue in random order. */
export async function isShuffled(tx: Tx, roomId: string): Promise<boolean> {
  const row = await tx.currentStream.findUnique({
    where: { userId: roomId },
    select: { shuffle: true },
  });
  return row?.shuffle ?? false;
}

/**
 * The unplayed tracks that aren't blocked, in random order. The order depends
 * only on the current track, so the next track is known while this one plays
 * (echo-player preloads it) and it is the one the room then moves to.
 */
async function shuffledPlayable(tx: Tx, roomId: string, currentId: string | null) {
  const unplayed = await tx.stream.findMany({
    where: { userId: roomId, played: false },
    select: { id: true, title: true, extractedId: true },
  });
  const candidates = unplayed.filter((c) => c.id !== currentId);
  const blocked = await blockedIds(
    tx,
    candidates.map((c) => c.extractedId),
  );
  const rank = (id: string) => createHash('sha256').update(`${currentId}:${id}`).digest('hex');
  return candidates
    .filter((c) => !blocked.has(c.extractedId))
    .map((track) => ({ track, rank: rank(track.id) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : 1))
    .map(({ track }) => track);
}

/**
 * The next track to play, skipping blocked videos: most upvoted, then oldest, or
 * a random one while shuffle is on.
 */
export async function findNextPlayable(tx: Tx, roomId: string): Promise<Stream | null> {
  const room = await tx.currentStream.findUnique({
    where: { userId: roomId },
    select: { shuffle: true, streamId: true },
  });
  if (room?.shuffle) {
    for (const { id } of await shuffledPlayable(tx, roomId, room.streamId)) {
      const track = await tx.stream.findFirst({ where: { id, userId: roomId, played: false } });
      if (track) return track; // otherwise it was removed from the web meanwhile
    }
    return null;
  }

  // Check the blocklist against a small batch of leading candidates instead
  // of pulling the entire blockedVideo table into memory on every skip.
  for (let skip = 0; ; skip += CANDIDATE_BATCH_SIZE) {
    const candidates = await tx.stream.findMany({
      where: { userId: roomId, played: false },
      orderBy: PLAY_ORDER,
      take: CANDIDATE_BATCH_SIZE,
      skip,
    });
    if (candidates.length === 0) return null;

    const blocked = await blockedIds(
      tx,
      candidates.map((c) => c.extractedId),
    );
    const playable = candidates.find((c) => !blocked.has(c.extractedId));
    if (playable) return playable;
    if (candidates.length < CANDIDATE_BATCH_SIZE) return null;
  }
}

/** Marks a track that is no longer current as ended. */
async function endTrack(tx: Tx, id: string, played: boolean | undefined, now: Date) {
  await tx.stream.updateMany({
    where: { id },
    data: {
      isLive: false,
      endedAt: now,
      // Normally marked when it started, but the web's session setup can
      // make a still-queued track current.
      ...(played ? {} : { played: true, playedTs: now }),
    },
  });
}

/**
 * Moves the room to its next track, or to nothing when none is left.
 *
 * `expected` guards against advancing twice: when given, nothing happens
 * unless it is still the current track (null meaning "nothing is playing").
 * Returns false only when that guard fails.
 */
export async function advanceRoom({
  userId,
  keyId,
  action,
  expected,
}: {
  userId: string;
  keyId: string;
  action: 'skip' | 'player:advance';
  expected?: string | null;
}): Promise<boolean> {
  const now = new Date();

  const result = await prismaClient.$transaction(async (tx) => {
    await lockRoom(tx, userId);

    const row = await tx.currentStream.findUnique({
      where: { userId },
      select: { streamId: true, stream: { select: { played: true } } },
    });
    const from = row?.streamId ?? null;
    if (expected !== undefined && expected !== from) return { matched: false, changed: false };

    if (from) await endTrack(tx, from, row?.stream?.played, now);

    let next = await findNextPlayable(tx, userId);
    while (next) {
      const started = await tx.stream.updateMany({
        where: { id: next.id, played: false },
        data: { played: true, playedTs: now, isLive: true, startedAt: now },
      });
      if (started.count > 0) break;
      next = await findNextPlayable(tx, userId); // removed from the web meanwhile
    }

    if (!from && !next) return { matched: true, changed: false };

    // The row is cleared rather than deleted, so stateVersion keeps counting.
    const track = { streamId: next?.id ?? null, currentTime: 0, isPaused: false };
    await tx.currentStream.upsert({
      where: { userId },
      update: { ...track, stateVersion: { increment: 1 } },
      create: { userId, ...track },
    });
    await writeAgentAudit(tx, { keyId, userId, action, streamId: from });
    return { matched: true, changed: true, nextId: next?.id };
  });

  if (result.changed && result.nextId) {
    // Makes web viewers of this room load the new track.
    broadcastToStream(userId, {
      type: 'sync',
      stream: { id: result.nextId },
      currentTime: 0,
      computedTime: 0,
      isPaused: false,
      updatedAt: now.toISOString(),
    });
  }
  return result.matched;
}

/** Deletes the room's unplayed tracks, but never the current one. Returns how many. */
export async function clearQueue({ userId, keyId }: { userId: string; keyId: string }) {
  return prismaClient.$transaction(async (tx) => {
    await lockRoom(tx, userId);

    // The web's session setup can make a still-unplayed track current.
    const row = await tx.currentStream.findUnique({
      where: { userId },
      select: { streamId: true },
    });
    const { count } = await tx.stream.deleteMany({
      where: { userId, played: false, ...(row?.streamId ? { id: { not: row.streamId } } : {}) },
    });
    if (count > 0) {
      await bumpStateVersion(tx, userId);
      await writeAgentAudit(tx, { keyId, userId, action: 'queue:clear', streamId: null });
    }
    return count;
  });
}

/**
 * Ends the current track and deletes the unplayed ones. Returns how many were
 * deleted. A room with neither is left untouched.
 */
export async function stopRoom({ userId, keyId }: { userId: string; keyId: string }) {
  const now = new Date();
  const { from, removed } = await prismaClient.$transaction(async (tx) => {
    await lockRoom(tx, userId);

    const row = await tx.currentStream.findUnique({
      where: { userId },
      select: { streamId: true, stream: { select: { played: true } } },
    });
    const from = row?.streamId ?? null;
    // First, so that the current track counts as played and isn't deleted.
    if (from) await endTrack(tx, from, row?.stream?.played, now);
    const { count: removed } = await tx.stream.deleteMany({ where: { userId, played: false } });
    if (!from && removed === 0) return { from, removed };

    if (row) {
      // Cleared rather than deleted, so stateVersion keeps counting.
      await tx.currentStream.update({
        where: { userId },
        data: {
          streamId: null,
          currentTime: 0,
          isPaused: false,
          stateVersion: { increment: 1 },
        },
      });
    }
    await writeAgentAudit(tx, { keyId, userId, action: 'stop', streamId: from });
    return { from, removed };
  });

  if (from) {
    // A stream id that isn't theirs makes web viewers reload the room, which is
    // now empty. isPaused silences them until then.
    broadcastToStream(userId, {
      type: 'sync',
      stream: { id: null },
      currentTime: 0,
      computedTime: 0,
      isPaused: true,
      updatedAt: now.toISOString(),
    });
  }
  return removed;
}

/** Pauses or resumes the room. Returns false if nothing is playing. */
export async function setPaused({
  userId,
  keyId,
  paused,
}: {
  userId: string;
  keyId: string;
  paused: boolean;
}): Promise<boolean> {
  const result = await prismaClient.$transaction(async (tx) => {
    await lockRoom(tx, userId);

    const row = await tx.currentStream.findUnique({
      where: { userId },
      select: { streamId: true, isPaused: true, currentTime: true, updatedAt: true },
    });
    if (!row?.streamId) return { playing: false };
    if (row.isPaused === paused) return { playing: true };

    // Position is currentTime plus the time since updatedAt while playing, so
    // pausing has to store where the track had got to.
    const updatedAt = new Date();
    const elapsed = row.isPaused ? 0 : (updatedAt.getTime() - row.updatedAt.getTime()) / 1000;
    const currentTime = row.currentTime + Math.max(0, elapsed);
    await tx.currentStream.update({
      where: { userId },
      data: { isPaused: paused, currentTime, updatedAt, stateVersion: { increment: 1 } },
    });
    await writeAgentAudit(tx, {
      keyId,
      userId,
      action: paused ? 'playback:pause' : 'playback:resume',
      streamId: row.streamId,
    });
    return { playing: true, sync: { currentTime, updatedAt } };
  });

  if (result.sync) {
    broadcastToStream(userId, {
      type: 'sync',
      currentTime: result.sync.currentTime,
      computedTime: result.sync.currentTime,
      isPaused: paused,
      updatedAt: result.sync.updatedAt.toISOString(),
    });
  }
  return result.playing;
}

/**
 * Turns shuffle on or off, or to the other setting if `enabled` is left out.
 * Returns the new setting. Only changes made with an API key are audited.
 */
export async function setShuffle({
  userId,
  keyId,
  enabled,
}: {
  userId: string;
  keyId?: string;
  enabled?: boolean;
}): Promise<boolean> {
  const { shuffle, changed } = await prismaClient.$transaction(async (tx) => {
    await lockRoom(tx, userId);

    const before = await isShuffled(tx, userId);
    const shuffle = enabled ?? !before;
    if (shuffle === before) return { shuffle, changed: false };

    // A room that has never played has no row to keep the setting in.
    if (shuffle) await tx.currentStream.createMany({ data: [{ userId }], skipDuplicates: true });
    // Raw SQL for the same reason as in bumpStateVersion: updatedAt must not change.
    await tx.$executeRaw`UPDATE "CurrentStream" SET "shuffle" = ${shuffle}, "stateVersion" = "stateVersion" + 1 WHERE "userId" = ${userId}`;
    if (keyId) await writeAgentAudit(tx, { keyId, userId, action: 'shuffle:set', streamId: null });
    return { shuffle, changed: true };
  });

  if (changed) broadcastToStream(userId, { type: 'shuffle_changed', shuffle });
  return shuffle;
}

/** The room's version alone (one primary-key read), or null if it has no state row yet. */
export async function getStateVersion(userId: string): Promise<number | null> {
  const row = await prismaClient.currentStream.findUnique({
    where: { userId },
    select: { stateVersion: true },
  });
  return row?.stateVersion ?? null;
}

export async function getPlayerState(userId: string): Promise<AgentPlayerState> {
  // Read the version before the queue: if the room changes in between, the
  // caller holds an old version and its next poll fetches everything again.
  const row = await prismaClient.currentStream.findUnique({
    where: { userId },
    select: {
      stateVersion: true,
      streamId: true,
      isPaused: true,
      shuffle: true,
      stream: { select: AGENT_TRACK_SELECT },
    },
  });

  const shuffle = row?.shuffle ?? false;
  const where = { userId, played: false };
  const [queueLength, upcoming] = await Promise.all([
    prismaClient.stream.count({ where }),
    // While shuffled, only the very next track is known.
    shuffle
      ? shuffledPlayable(prismaClient, userId, row?.streamId ?? null).then((t) => t.slice(0, 1))
      : prismaClient.stream.findMany({
          where,
          orderBy: PLAY_ORDER,
          take: CANDIDATE_BATCH_SIZE,
          select: { id: true, title: true, extractedId: true },
        }),
  ]);
  const blocked = await blockedIds(
    prismaClient,
    upcoming.map((s) => s.extractedId),
  );

  let current: AgentPlayerState['current'] = null;
  if (row?.stream) {
    const { id, extractedId, title, thumbnail, type } = toAgentTrack(row.stream);
    current = { id, extractedId, title, thumbnail, type };
  }
  return {
    version: row?.stateVersion ?? 0,
    current,
    isPaused: row?.isPaused ?? false,
    shuffle,
    queueLength,
    next: upcoming
      // The web's session setup can make a still-unplayed track current.
      .filter((s) => s.id !== row?.streamId && !blocked.has(s.extractedId))
      .slice(0, NEXT_PREVIEW_LENGTH)
      .map(({ id, extractedId, title }) => ({ id, extractedId, title })),
  };
}
