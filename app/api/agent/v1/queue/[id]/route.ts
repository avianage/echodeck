export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { prismaClient } from '@/app/lib/db';
import { writeAgentAudit } from '@/app/lib/agentAudit';
import { requireApiKey } from '@/app/lib/apiKey';
import { bumpStateVersion, lockRoom } from '@/app/lib/roomState';
import { logger } from '@/lib/logger';

// DELETE /api/agent/v1/queue/{id} — remove an unplayed track from the key's own room.
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await requireApiKey(req, 'queue:remove');
    if (auth instanceof NextResponse) return auth;
    const { userId, keyId } = auth;
    const { id } = await params;

    const removed = await prismaClient.$transaction(async (tx) => {
      await lockRoom(tx, userId);
      const { count } = await tx.stream.deleteMany({ where: { id, userId, played: false } });
      if (count === 0) return false;
      await bumpStateVersion(tx, userId);
      await writeAgentAudit(tx, { keyId, userId, action: 'queue:remove', streamId: id });
      return true;
    });

    if (!removed) {
      return NextResponse.json({ message: 'Track not found in the queue' }, { status: 404 });
    }
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    logger.error({ err }, 'Agent queue remove failed');
    return NextResponse.json({ message: 'Failed to remove track' }, { status: 500 });
  }
}
