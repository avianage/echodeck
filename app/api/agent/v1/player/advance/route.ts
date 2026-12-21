export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { AgentAdvanceSchema } from '@/app/lib/agentSchemas';
import { readBody } from '@/app/lib/agentTracks';
import { requireApiKey } from '@/app/lib/apiKey';
import { advanceRoom, getPlayerState } from '@/app/lib/roomState';
import { logger } from '@/lib/logger';

// POST /api/agent/v1/player/advance — { finishedStreamId }: echo-player reports
// that a track ended (or null, to start an idle room). If the room has already
// moved on, nothing changes and the current state is returned, so retries are safe.
export async function POST(req: NextRequest) {
  try {
    const auth = await requireApiKey(req, 'player:state');
    if (auth instanceof NextResponse) return auth;
    const { userId, keyId } = auth;

    const body = await readBody(req, AgentAdvanceSchema);
    if (body instanceof NextResponse) return body;

    await advanceRoom({
      userId,
      keyId,
      action: 'player:advance',
      expected: body.finishedStreamId,
    });
    return NextResponse.json(await getPlayerState(userId));
  } catch (err) {
    logger.error({ err }, 'Agent player advance failed');
    return NextResponse.json({ message: 'Failed to advance' }, { status: 500 });
  }
}
