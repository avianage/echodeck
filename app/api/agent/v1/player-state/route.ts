export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { requireApiKey } from '@/app/lib/apiKey';
import { getPlayerState, getStateVersion } from '@/app/lib/roomState';
import { logger } from '@/lib/logger';

// GET /api/agent/v1/player-state?sinceVersion=N — everything echo-player needs,
// or { version, unchanged: true } when N is still the current version.
export async function GET(req: NextRequest) {
  try {
    const auth = await requireApiKey(req, 'player:state');
    if (auth instanceof NextResponse) return auth;

    const since = req.nextUrl.searchParams.get('sinceVersion');
    if (since !== null) {
      if (!/^\d+$/.test(since)) {
        return NextResponse.json({ message: 'sinceVersion must be an integer' }, { status: 400 });
      }
      const version = await getStateVersion(auth.userId);
      if (version === Number(since)) return NextResponse.json({ version, unchanged: true });
    }

    return NextResponse.json(await getPlayerState(auth.userId));
  } catch (err) {
    logger.error({ err }, 'Agent player-state failed');
    return NextResponse.json({ message: 'Failed to fetch player state' }, { status: 500 });
  }
}
