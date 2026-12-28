export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { AgentShuffleSchema, type AgentShuffleResponse } from '@/app/lib/agentSchemas';
import { readBody } from '@/app/lib/agentTracks';
import { requireApiKey } from '@/app/lib/apiKey';
import { setShuffle } from '@/app/lib/roomState';
import { logger } from '@/lib/logger';

// POST /api/agent/v1/shuffle — { enabled? }: turn shuffle on or off in the key's
// own room, or toggle it. It stays that way until changed.
export async function POST(req: NextRequest) {
  try {
    const auth = await requireApiKey(req, 'playback:control');
    if (auth instanceof NextResponse) return auth;
    const { userId, keyId } = auth;

    const body = await readBody(req, AgentShuffleSchema);
    if (body instanceof NextResponse) return body;

    const shuffle = await setShuffle({ userId, keyId, enabled: body.enabled });
    const response: AgentShuffleResponse = { shuffle };
    return NextResponse.json(response);
  } catch (err) {
    logger.error({ err }, 'Agent shuffle failed');
    return NextResponse.json({ message: 'Failed to change shuffle' }, { status: 500 });
  }
}
