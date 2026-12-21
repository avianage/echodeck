import crypto from 'node:crypto';

// Pure key helpers, kept free of app imports so scripts/agent-key.ts can use them.

export const API_KEY_SCOPES = [
  'queue:read',
  'queue:add',
  'queue:remove',
  'playback:control',
  'player:state',
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

// ed_<8 hex chars>_<32 random bytes, base64url>
const API_KEY_REGEX = /^ed_([0-9a-f]{8})_[A-Za-z0-9_-]{43}$/;

// A plain SHA-256 is enough here: the key carries 256 bits of randomness, so
// unlike a password it can't be guessed and needs no slow hash.
export function hashApiKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

export function generateApiKey(): { key: string; prefix: string; keyHash: string } {
  const prefix = crypto.randomBytes(4).toString('hex');
  const key = `ed_${prefix}_${crypto.randomBytes(32).toString('base64url')}`;
  return { key, prefix, keyHash: hashApiKey(key) };
}

/** Returns the lookup prefix, or null if the text isn't shaped like one of our keys. */
export function parseApiKeyPrefix(key: string): string | null {
  return API_KEY_REGEX.exec(key)?.[1] ?? null;
}

export function apiKeyMatchesHash(key: string, storedHash: string): boolean {
  const actual = Buffer.from(hashApiKey(key), 'hex');
  const expected = Buffer.from(storedHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
