export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { prismaClient } from '@/app/lib/db';
import { requireApiKey } from '@/app/lib/apiKey';
import type { AgentQueueItem, AgentQueueResponse } from '@/app/lib/agentSchemas';
import { writeAgentAudit } from '@/app/lib/agentAudit';
import { AGENT_TRACK_SELECT, resolveQueryFromBody, toAgentTrack } from '@/app/lib/agentTracks';
import { bumpStateVersion, clearQueue, isShuffled, lockRoom } from '@/app/lib/roomState';
import { logger } from '@/lib/logger';

const MAX_QUEUE_LENGTH = parseInt(process.env.MAX_QUEUE_LENGTH || '200', 10);

// GET /api/agent/v1/queue — unplayed tracks in the key's own room, in play order
// unless shuffle is on.
export async function GET(req: NextRequest) {
  try {
    const auth = await requireApiKey(req, 'queue:read');
    if (auth instanceof NextResponse) return auth;

    const [shuffle, streams] = await Promise.all([
      isShuffled(prismaClient, auth.userId),
      prismaClient.stream.findMany({
        where: { userId: auth.userId, played: false },
        orderBy: [{ upvotes: { _count: 'desc' } }, { createdAt: 'asc' }],
        select: { ...AGENT_TRACK_SELECT, _count: { select: { upvotes: true } } },
      }),
    ]);

    const queue: AgentQueueItem[] = streams.map((s) => ({
      ...toAgentTrack(s),
      upvotes: s._count.upvotes,
    }));
    const body: AgentQueueResponse = { queue, shuffle };
    return NextResponse.json(body);
  } catch (err) {
    logger.error({ err }, 'Agent queue list failed');
    return NextResponse.json({ message: 'Failed to fetch queue' }, { status: 500 });
  }
}

// POST /api/agent/v1/queue — { query }: resolve one track and add it to the
// key's own room.
export async function POST(req: NextRequest) {
  try {
    const auth = await requireApiKey(req, 'queue:add');
    if (auth instanceof NextResponse) return auth;
    const { userId, keyId } = auth;

    const track = await resolveQueryFromBody(req);
    if (track instanceof NextResponse) return track;

    const blocked = await prismaClient.blockedVideo.findUnique({
      where: { videoId: track.extractedId },
    });
    if (blocked) {
      return NextResponse.json(
        { message: 'This video is blocked or has embed restrictions.' },
        { status: 400 },
      );
    }

    const result = await prismaClient.$transaction(async (tx) => {
      // Parallel adds take turns: each one counts only after the previous
      // insert has committed, so the cap holds.
      await lockRoom(tx, userId);

      // Same rule as the web app: only a creator can add to their own room.
      const room = await tx.user.findUnique({
        where: { id: userId },
        select: { platformRole: true, isPublic: true },
      });
      if (!room || room.platformRole === 'MEMBER') return 'not-creator' as const;

      const queued = await tx.stream.count({ where: { userId, played: false } });
      if (queued >= MAX_QUEUE_LENGTH) return 'full' as const;

      const created = await tx.stream.create({
        data: {
          userId,
          addedById: userId,
          url: track.url,
          extractedId: track.extractedId,
          type: track.type,
          title: track.title,
          smallImg: track.thumbnail,
          bigImg: `https://img.youtube.com/vi/${track.extractedId}/maxresdefault.jpg`,
          isPublic: room.isPublic,
        },
        select: AGENT_TRACK_SELECT,
      });
      await bumpStateVersion(tx, userId);
      await writeAgentAudit(tx, { keyId, userId, action: 'queue:add', streamId: created.id });
      return created;
    });

    if (result === 'not-creator') {
      return NextResponse.json({ message: 'Creator access required.' }, { status: 403 });
    }
    if (result === 'full') {
      return NextResponse.json(
        { message: `Queue is full (${MAX_QUEUE_LENGTH} songs max).` },
        { status: 400 },
      );
    }

    logger.info({ keyId, userId, streamId: result.id }, 'Agent added track to queue');
    const stream: AgentQueueItem = { ...toAgentTrack(result), upvotes: 0 };
    return NextResponse.json({ stream }, { status: 201 });
  } catch (err) {
    logger.error({ err }, 'Agent queue add failed');
    return NextResponse.json({ message: 'Failed to add track' }, { status: 500 });
  }
}

// DELETE /api/agent/v1/queue — remove every unplayed track from the key's own
// room. The current track plays on. Safe to repeat.
export async function DELETE(req: NextRequest) {
  try {
    const auth = await requireApiKey(req, 'queue:remove');
    if (auth instanceof NextResponse) return auth;
    const { userId, keyId } = auth;

    return NextResponse.json({ removed: await clearQueue({ userId, keyId }) });
  } catch (err) {
    logger.error({ err }, 'Agent queue clear failed');
    return NextResponse.json({ message: 'Failed to clear queue' }, { status: 500 });
  }
}
