import type { Prisma } from '@prisma/client';

export type AgentAction =
  | 'queue:add'
  | 'queue:remove'
  | 'queue:clear'
  | 'playlist:add'
  | 'skip'
  | 'stop'
  | 'playback:pause'
  | 'playback:resume'
  | 'queue:shuffle'
  | 'player:advance';

export interface AgentAuditEntry {
  keyId: string;
  userId: string;
  action: AgentAction;
  /**
   * The track acted on. For skip, stop and advance, the one being left (null if
   * none was playing). Null for changes to many tracks at once, or to none.
   */
  streamId: string | null;
}

/** Call inside the transaction making the change, so neither is saved without the other. */
export async function writeAgentAudit(tx: Prisma.TransactionClient, entry: AgentAuditEntry) {
  await tx.agentAuditLog.create({ data: entry });
}
