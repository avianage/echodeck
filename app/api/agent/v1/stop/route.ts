export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { AgentStopSchema, type AgentStopResponse } from '@/app/lib/agentSchemas';
import { readBody } from '@/app/lib/agentTracks';
import { requireApiKey } from '@/app/lib/apiKey';
import { getPlayerState, stopRoom } from '@/app/lib/roomState';
import { logger } from '@/lib/logger';

// POST /api/agent/v1/stop — end the current track and empty the queue in the
// key's own room. Safe to repeat: an idle room is left as it is.
export async function POST(req: NextRequest) {
  try {
    const auth = await requireApiKey(req, 'playback:control');
    if (auth instanceof NextResponse) return auth;
    const { userId, keyId } = auth;

    const body = await readBody(req, AgentStopSchema);
    if (body instanceof NextResponse) return body;

    const removed = await stopRoom({ userId, keyId });
    const response: AgentStopResponse = { ...(await getPlayerState(userId)), removed };
    return NextResponse.json(response);
  } catch (err) {
    logger.error({ err }, 'Agent stop failed');
    return NextResponse.json({ message: 'Failed to stop' }, { status: 500 });
  }
}
