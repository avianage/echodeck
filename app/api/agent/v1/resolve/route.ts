export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { requireApiKey } from '@/app/lib/apiKey';
import { resolveQueryFromBody } from '@/app/lib/agentTracks';
import { logger } from '@/lib/logger';

// POST /api/agent/v1/resolve — { query } to track metadata. Changes nothing
// and never returns a direct audio URL.
export async function POST(req: NextRequest) {
  try {
    const auth = await requireApiKey(req, 'queue:read');
    if (auth instanceof NextResponse) return auth;

    const track = await resolveQueryFromBody(req);
    if (track instanceof NextResponse) return track;

    const { title, type, url, extractedId, thumbnail } = track;
    return NextResponse.json({ track: { title, type, url, extractedId, thumbnail } });
  } catch (err) {
    logger.error({ err }, 'Agent resolve failed');
    return NextResponse.json({ message: 'Failed to resolve track' }, { status: 500 });
  }
}
