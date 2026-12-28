export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { AgentShuffleSchema, type AgentShuffleResponse } from '@/app/lib/agentSchemas';
import { readBody } from '@/app/lib/agentTracks';
import { requireApiKey } from '@/app/lib/apiKey';
import { shuffleQueue } from '@/app/lib/roomState';
import { logger } from '@/lib/logger';

const TRACKS_SHOWN = 10;

// POST /api/agent/v1/shuffle — put the waiting tracks of the key's own room in a
// new random order. Each call gives another one. The current track plays on.
export async function POST(req: NextRequest) {
  try {
    const auth = await requireApiKey(req, 'playback:control');
    if (auth instanceof NextResponse) return auth;
    const { userId, keyId } = auth;

    const body = await readBody(req, AgentShuffleSchema);
    if (body instanceof NextResponse) return body;

    const queue = await shuffleQueue({ userId, keyId });
    const response: AgentShuffleResponse = {
      shuffled: queue.length,
      next: queue.slice(0, TRACKS_SHOWN),
    };
    return NextResponse.json(response);
  } catch (err) {
    logger.error({ err }, 'Agent shuffle failed');
    return NextResponse.json({ message: 'Failed to shuffle the queue' }, { status: 500 });
  }
}
