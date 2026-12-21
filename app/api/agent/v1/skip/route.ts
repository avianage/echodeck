export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { AgentSkipSchema } from '@/app/lib/agentSchemas';
import { readBody } from '@/app/lib/agentTracks';
import { requireApiKey } from '@/app/lib/apiKey';
import { advanceRoom, getPlayerState } from '@/app/lib/roomState';
import { logger } from '@/lib/logger';

// POST /api/agent/v1/skip — { fromStreamId? }: move the key's own room to its
// next track. With fromStreamId, repeating the request can't skip twice.
export async function POST(req: NextRequest) {
  try {
    const auth = await requireApiKey(req, 'playback:control');
    if (auth instanceof NextResponse) return auth;
    const { userId, keyId } = auth;

    const body = await readBody(req, AgentSkipSchema);
    if (body instanceof NextResponse) return body;

    const advanced = await advanceRoom({
      userId,
      keyId,
      action: 'skip',
      expected: body.fromStreamId,
    });
    const state = await getPlayerState(userId);
    if (!advanced) {
      return NextResponse.json(
        { message: 'That track is no longer playing', ...state },
        { status: 409 },
      );
    }
    return NextResponse.json(state);
  } catch (err) {
    logger.error({ err }, 'Agent skip failed');
    return NextResponse.json({ message: 'Failed to skip' }, { status: 500 });
  }
}
