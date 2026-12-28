export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { prismaClient } from '@/app/lib/db';
import { writeAgentAudit } from '@/app/lib/agentAudit';
import { loadPlaylist, parsePlaylistUrl } from '@/app/lib/agentPlaylist';
import { AgentPlaylistSchema, type AgentPlaylistResponse } from '@/app/lib/agentSchemas';
import { readBody } from '@/app/lib/agentTracks';
import { requireApiKey } from '@/app/lib/apiKey';
import { blockedIds, bumpStateVersion, lockRoom } from '@/app/lib/roomState';
import { logger } from '@/lib/logger';

const MAX_QUEUE_LENGTH = parseInt(process.env.MAX_QUEUE_LENGTH || '200', 10);
const TITLES_SHOWN = 5;

const queueFull = () =>
  NextResponse.json({ message: `Queue is full (${MAX_QUEUE_LENGTH} songs max).` }, { status: 400 });

// POST /api/agent/v1/queue/playlist — { url }: add a YouTube or Spotify
// playlist's tracks to the key's own room, as many as fit.
export async function POST(req: NextRequest) {
  try {
    const auth = await requireApiKey(req, 'queue:add');
    if (auth instanceof NextResponse) return auth;
    const { userId, keyId } = auth;

    const body = await readBody(req, AgentPlaylistSchema);
    if (body instanceof NextResponse) return body;
    const link = parsePlaylistUrl(body.url);
    if (!link) {
      return NextResponse.json(
        { message: 'Unsupported link. Use an https YouTube or Spotify playlist URL.' },
        { status: 400 },
      );
    }

    // Only saves loading a playlist for nothing; the check that counts is below.
    const where = { userId, played: false };
    if ((await prismaClient.stream.count({ where })) >= MAX_QUEUE_LENGTH) return queueFull();

    const playlist = await loadPlaylist(link);
    if (!playlist.ok) {
      // 503 rather than 502 or 504, whose bodies Cloudflare replaces with its own page.
      const status = playlist.reason === 'timeout' ? 503 : 404;
      return NextResponse.json({ message: playlist.message }, { status });
    }

    const result = await prismaClient.$transaction(async (tx) => {
      // As in POST /queue: parallel adds take turns, so the cap holds.
      await lockRoom(tx, userId);

      const room = await tx.user.findUnique({
        where: { id: userId },
        select: { platformRole: true, isPublic: true },
      });
      if (!room || room.platformRole === 'MEMBER') return 'not-creator' as const;

      const queued = await tx.stream.findMany({
        where,
        select: { extractedId: true, createdAt: true },
      });
      const slots = MAX_QUEUE_LENGTH - queued.length;
      if (slots <= 0) return 'full' as const;

      const blocked = await blockedIds(
        tx,
        playlist.tracks.map((track) => track.extractedId),
      );
      const seen = new Set(queued.map((track) => track.extractedId));
      const skipped = { blocked: 0, duplicate: 0, unresolved: playlist.unresolved, queueFull: 0 };
      const wanted = playlist.tracks.filter(({ extractedId }) => {
        if (blocked.has(extractedId)) skipped.blocked++;
        else if (seen.has(extractedId)) skipped.duplicate++;
        else return seen.add(extractedId);
        return false;
      });
      const adding = wanted.slice(0, slots);
      skipped.queueFull = wanted.length - adding.length;

      if (adding.length > 0) {
        // Tracks added since the last shuffle play in createdAt order, and rows inserted together would
        // share one time. Space them out, after everything already queued.
        const first = Math.max(Date.now(), ...queued.map((t) => t.createdAt.getTime() + 1));
        await tx.stream.createMany({
          data: adding.map((track, index) => ({
            userId,
            addedById: userId,
            url: `https://www.youtube.com/watch?v=${track.extractedId}`,
            extractedId: track.extractedId,
            type: track.type,
            title: track.title,
            smallImg: track.thumbnail,
            bigImg: `https://img.youtube.com/vi/${track.extractedId}/maxresdefault.jpg`,
            isPublic: room.isPublic,
            createdAt: new Date(first + index),
          })),
        });
        await bumpStateVersion(tx, userId);
        await writeAgentAudit(tx, { keyId, userId, action: 'playlist:add', streamId: null });
      }

      const response: AgentPlaylistResponse = {
        added: adding.length,
        skipped,
        totalFound: playlist.totalFound,
        queueLength: queued.length + adding.length,
        titles: adding.slice(0, TITLES_SHOWN).map((track) => track.title),
      };
      return response;
    });

    if (result === 'not-creator') {
      return NextResponse.json({ message: 'Creator access required.' }, { status: 403 });
    }
    if (result === 'full') return queueFull();

    const { added, skipped, totalFound } = result;
    logger.info(
      { keyId, userId, source: link.source, added, skipped, totalFound },
      'Agent added a playlist to queue',
    );
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    logger.error({ err }, 'Agent playlist add failed');
    return NextResponse.json({ message: 'Failed to add playlist' }, { status: 500 });
  }
}
