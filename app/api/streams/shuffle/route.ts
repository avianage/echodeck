export const dynamic = 'force-dynamic';
import { getServerSession } from 'next-auth';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authOptions } from '@/app/lib/auth';
import { prismaClient } from '@/app/lib/db';
import { getStreamRole } from '@/app/lib/getSessionRole';
import { hasPermission } from '@/app/lib/permissions';
import { isRateLimited } from '@/app/lib/rateLimit';
import { setShuffle } from '@/app/lib/roomState';
import { logger } from '@/lib/logger';

const ShuffleSchema = z.object({ creatorId: z.string().min(1), enabled: z.boolean() });

// PATCH /api/streams/shuffle — { creatorId, enabled }: whoever may skip in a
// room may also change its shuffle setting.
export async function PATCH(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    const userId = session?.user?.id;
    if (!userId) return NextResponse.json({ message: 'Unauthorized' }, { status: 401 });

    if (isRateLimited(`shuffle:${userId}`, 20, 60 * 1000)) {
      return NextResponse.json({ message: 'Too many requests' }, { status: 429 });
    }

    const parsed = ShuffleSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ message: 'Invalid request body' }, { status: 400 });
    }
    const { creatorId, enabled } = parsed.data;

    const [role, room] = await Promise.all([
      getStreamRole(userId, creatorId), // BANNED if banned or timed out
      prismaClient.currentStream.findUnique({
        where: { userId: creatorId },
        select: { mode: true },
      }),
    ]);
    if (!hasPermission(role, 'playback:skip', room?.mode === 'JAM' ? 'JAM' : 'BROADCAST')) {
      return NextResponse.json({ message: 'Unauthorized' }, { status: 403 });
    }

    return NextResponse.json({ shuffle: await setShuffle({ userId: creatorId, enabled }) });
  } catch (err) {
    logger.error({ err }, 'Changing shuffle failed');
    return NextResponse.json({ message: 'Failed to change shuffle' }, { status: 500 });
  }
}
