export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { AgentPlaybackSchema } from '@/app/lib/agentSchemas';
import { readBody } from '@/app/lib/agentTracks';
import { requireApiKey } from '@/app/lib/apiKey';
import { getPlayerState, setPaused } from '@/app/lib/roomState';
import { logger } from '@/lib/logger';

// POST /api/agent/v1/playback — { action: "pause" | "resume" } for the key's
// own room. This records the state; echo-player acts on it.
export async function POST(req: NextRequest) {
  try {
    const auth = await requireApiKey(req, 'playback:control');
    if (auth instanceof NextResponse) return auth;
    const { userId, keyId } = auth;

    const body = await readBody(req, AgentPlaybackSchema);
    if (body instanceof NextResponse) return body;

    const playing = await setPaused({ userId, keyId, paused: body.action === 'pause' });
    const state = await getPlayerState(userId);
    if (!playing) {
      return NextResponse.json({ message: 'Nothing is playing', ...state }, { status: 409 });
    }
    return NextResponse.json(state);
  } catch (err) {
    logger.error({ err }, 'Agent playback failed');
    return NextResponse.json({ message: 'Failed to change playback' }, { status: 500 });
  }
}
