import { NextRequest, NextResponse } from 'next/server';
import { prismaClient } from '@/app/lib/db';
import { apiKeyMatchesHash, parseApiKeyPrefix, type ApiKeyScope } from '@/app/lib/apiKeyCrypto';
import { getRetryAfterSeconds, isRateLimited } from '@/app/lib/rateLimit';
import { logger } from '@/lib/logger';

export { generateApiKey } from '@/app/lib/apiKeyCrypto';

export interface ApiKeyAuth {
  /** The key's owner, which is also the only room the key may act in. */
  userId: string;
  scopes: string[];
  keyId: string;
}

// lastUsedAt is informational, so a busy key doesn't need a write per request.
const LAST_USED_WRITE_INTERVAL_MS = 60 * 1000;

export function positiveIntEnv(name: string, fallback: number): number {
  const value = parseInt(process.env[name] ?? '', 10);
  return value > 0 ? value : fallback;
}

/** Returns null for a missing, malformed, unknown or revoked key, or a banned/deleted owner. */
export async function authenticateApiKey(req: NextRequest): Promise<ApiKeyAuth | null> {
  const key = /^Bearer +(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  const prefix = key ? parseApiKeyPrefix(key) : null;
  if (!key || !prefix) return null;

  const record = await prismaClient.apiKey.findUnique({
    where: { prefix },
    select: {
      id: true,
      keyHash: true,
      userId: true,
      scopes: true,
      revokedAt: true,
      lastUsedAt: true,
      user: { select: { isBanned: true, bannedUntil: true, deletedAt: true } },
    },
  });
  if (!record || !apiKeyMatchesHash(key, record.keyHash) || record.revokedAt) return null;

  const { isBanned, bannedUntil, deletedAt } = record.user;
  if (isBanned || (bannedUntil && bannedUntil > new Date()) || deletedAt) return null;

  if (
    !record.lastUsedAt ||
    Date.now() - record.lastUsedAt.getTime() > LAST_USED_WRITE_INTERVAL_MS
  ) {
    // Best effort: never delay or fail the request over this.
    prismaClient.apiKey
      .update({ where: { id: record.id }, data: { lastUsedAt: new Date() } })
      .catch((err) => logger.warn({ err, keyId: record.id }, 'API key lastUsedAt update failed'));
  }

  return { userId: record.userId, scopes: record.scopes, keyId: record.id };
}

/**
 * Gate for every /api/agent/v1 handler: valid key, then per-key rate limit,
 * then scope. Returns the key's identity, or the error response to send.
 */
export async function requireApiKey(
  req: NextRequest,
  scope: ApiKeyScope,
): Promise<ApiKeyAuth | NextResponse> {
  const auth = await authenticateApiKey(req);
  if (!auth) {
    return NextResponse.json(
      { message: 'Invalid or missing API key' },
      { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } },
    );
  }

  const limitKey = `agent:${auth.keyId}`;
  const windowMs = positiveIntEnv('RATE_LIMIT_AGENT_WINDOW_SECONDS', 60) * 1000;
  if (isRateLimited(limitKey, positiveIntEnv('RATE_LIMIT_AGENT', 60), windowMs)) {
    return NextResponse.json(
      { message: 'Too many requests' },
      { status: 429, headers: { 'Retry-After': String(getRetryAfterSeconds(limitKey)) } },
    );
  }

  if (!auth.scopes.includes(scope)) {
    return NextResponse.json({ message: `API key lacks scope: ${scope}` }, { status: 403 });
  }

  return auth;
}
