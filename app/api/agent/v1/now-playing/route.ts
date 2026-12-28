export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { prismaClient } from '@/app/lib/db';
import { requireApiKey } from '@/app/lib/apiKey';
import type { AgentNowPlayingResponse } from '@/app/lib/agentSchemas';
import { AGENT_TRACK_SELECT, toAgentTrack } from '@/app/lib/agentTracks';
import { logger } from '@/lib/logger';

// GET /api/agent/v1/now-playing — the current track in the key's own room, or
// nowPlaying: null, and whether shuffle is on. An idle room is a normal state, so it isn't a 404.
export async function GET(req: NextRequest) {
  try {
    const auth = await requireApiKey(req, 'queue:read');
    if (auth instanceof NextResponse) return auth;

    const current = await prismaClient.currentStream.findUnique({
      where: { userId: auth.userId },
      select: {
        isPaused: true,
        shuffle: true,
        currentTime: true,
        updatedAt: true,
        stream: { select: AGENT_TRACK_SELECT },
      },
    });

    const body: AgentNowPlayingResponse = {
      nowPlaying: current?.stream
        ? {
            ...toAgentTrack(current.stream),
            isPaused: current.isPaused,
            currentTime: current.currentTime,
            updatedAt: current.updatedAt.toISOString(),
          }
        : null,
      shuffle: current?.shuffle ?? false,
    };
    return NextResponse.json(body);
  } catch (err) {
    logger.error({ err }, 'Agent now-playing failed');
    return NextResponse.json({ message: 'Failed to fetch now playing' }, { status: 500 });
  }
}
