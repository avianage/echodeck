import type { Prisma } from '@prisma/client';

// The one definition of the order a queue plays in. Everything that lists or
// advances a queue uses it, so what people see is what plays.

/**
 * Most upvoted first, then as last shuffled, then oldest first. Tracks added
 * since the last shuffle have no position, which puts them after the others.
 * The id only settles ties: a playlist's tracks can share one createdAt.
 */
export const PLAY_ORDER = [
  { upvotes: { _count: 'desc' } },
  { position: { sort: 'asc', nulls: 'last' } },
  { createdAt: 'asc' },
  { id: 'asc' },
] satisfies Prisma.StreamOrderByWithRelationInput[];

interface Ordered {
  id: string;
  upvotes: number;
  position?: number | null;
  createdAt: string | Date;
}

/** PLAY_ORDER for sorting in the browser, say after a vote that isn't saved yet. */
export function comparePlayOrder(a: Ordered, b: Ordered): number {
  if (a.upvotes !== b.upvotes) return b.upvotes - a.upvotes;
  const [x, y] = [a.position ?? null, b.position ?? null];
  if (x !== y) return x === null ? 1 : y === null ? -1 : x - y;
  const age = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  return age || (a.id < b.id ? -1 : 1);
}

/**
 * A random order for tracks given in play order: `positions` to store, and the
 * `playOrder` that results, where upvotes still come first. That differs from
 * the order given, unless votes alone decide it.
 */
export function shuffled<T extends { upvotes: number }>(tracks: T[]) {
  const byVotes = (order: T[]) => [...order].sort((a, b) => b.upvotes - a.upvotes); // stable
  let positions = [...tracks];
  for (let i = positions.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [positions[i], positions[j]] = [positions[j], positions[i]];
  }
  if (byVotes(positions).every((track, i) => track === tracks[i])) {
    positions = [...tracks].reverse();
  }
  return { positions, playOrder: byVotes(positions) };
}
