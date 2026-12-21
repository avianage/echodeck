import type { Prisma } from '@prisma/client';

export type AgentAction =
  | 'queue:add'
  | 'queue:remove'
  | 'skip'
  | 'playback:pause'
  | 'playback:resume'
  | 'player:advance';

export interface AgentAuditEntry {
  keyId: string;
  userId: string;
  action: AgentAction;
  /** The track acted on. For skip and advance, the one being left (null when starting from idle). */
  streamId: string | null;
}

/** Call inside the transaction making the change, so neither is saved without the other. */
export async function writeAgentAudit(tx: Prisma.TransactionClient, entry: AgentAuditEntry) {
  await tx.agentAuditLog.create({ data: entry });
}
