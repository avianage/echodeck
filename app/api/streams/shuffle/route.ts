export const dynamic = 'force-dynamic';
import { getServerSession } from 'next-auth';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authOptions } from '@/app/lib/auth';
import { getStreamRole } from '@/app/lib/getSessionRole';
import { hasPermission } from '@/app/lib/permissions';
import { isRateLimited } from '@/app/lib/rateLimit';
import { shuffleQueue } from '@/app/lib/roomState';
import { logger } from '@/lib/logger';

const ShuffleSchema = z.object({ creatorId: z.string().min(1) });

// POST /api/streams/shuffle — { creatorId }: put the room's waiting tracks in a
// new random order. For the owner and moderators, also in a jam.
export async function POST(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    const userId = session?.user?.id;
    if (!userId) return NextResponse.json({ message: 'Unauthorized' }, { status: 401 });

    if (isRateLimited(`shuffle:${userId}`, 1, 2000)) {
      return NextResponse.json({ message: 'Too many requests' }, { status: 429 });
    }

    const parsed = ShuffleSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ message: 'Invalid request body' }, { status: 400 });
    }
    const { creatorId } = parsed.data;

    const role = await getStreamRole(userId, creatorId); // BANNED if banned or timed out
    if (!hasPermission(role, 'queue:shuffle')) {
      return NextResponse.json({ message: 'Unauthorized' }, { status: 403 });
    }

    const queue = await shuffleQueue({ userId: creatorId });
    return NextResponse.json({ shuffled: queue.length });
  } catch (err) {
    logger.error({ err }, 'Shuffling the queue failed');
    return NextResponse.json({ message: 'Failed to shuffle the queue' }, { status: 500 });
  }
}
