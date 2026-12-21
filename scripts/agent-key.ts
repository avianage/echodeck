#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * Manage API keys for /api/agent/v1.
 *
 *   npx tsx scripts/agent-key.ts create --name "echo prod" --scopes queue:read,queue:add
 *   npx tsx scripts/agent-key.ts list
 *   npx tsx scripts/agent-key.ts revoke <id|prefix>
 *
 * Scopes: queue:read, queue:add, queue:remove, playback:control, player:state.
 * A key's scopes are fixed; to change them, create a new key and revoke the old one.
 *
 * Needs DATABASE_URL (from .env or the environment) and the ApiKey migration.
 * `create` prints the key once; only its hash is stored, so it can't be shown again.
 */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { API_KEY_SCOPES, generateApiKey } from '../app/lib/apiKeyCrypto';

const AGENT_USERNAME = 'echo_agent';
const USAGE = `Usage:
  agent-key create --name <name> --scopes <${API_KEY_SCOPES.join(',')}>
  agent-key list
  agent-key revoke <id|prefix>`;

/** An expected failure whose message is safe to print. */
class CliError extends Error {}

function parseScopes(input: string | undefined): string[] {
  const scopes = [
    ...new Set(
      (input ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  const unknown = scopes.filter((s) => !(API_KEY_SCOPES as readonly string[]).includes(s));
  if (!scopes.length || unknown.length) {
    throw new CliError(`--scopes must list one or more of: ${API_KEY_SCOPES.join(', ')}`);
  }
  return scopes;
}

async function getOrCreateAgentUser(prisma: PrismaClient): Promise<string> {
  const existing = await prisma.user.findUnique({
    where: { username: AGENT_USERNAME },
    select: { id: true, email: true, platformRole: true },
  });
  if (existing) {
    // Anyone could have registered this username; never hand out a key to a
    // real person's account or to an admin.
    if (existing.email || existing.platformRole !== 'CREATOR') {
      throw new CliError(
        `User "${AGENT_USERNAME}" exists but is not the service user (expected no email and role CREATOR).`,
      );
    }
    return existing.id;
  }

  const user = await prisma.user.create({
    data: { username: AGENT_USERNAME, displayName: 'Echo', platformRole: 'CREATOR' },
    select: { id: true },
  });
  console.log(`Created service user ${AGENT_USERNAME} (${user.id})`);
  return user.id;
}

async function create(prisma: PrismaClient, name: string | undefined, scopeList?: string) {
  if (!name?.trim()) throw new CliError('--name is required');
  const scopes = parseScopes(scopeList);
  const userId = await getOrCreateAgentUser(prisma);
  const { key, prefix, keyHash } = generateApiKey();
  const { id } = await prisma.apiKey.create({
    data: { name: name.trim(), prefix, keyHash, userId, scopes },
    select: { id: true },
  });
  console.log(`Created key ${id} (prefix ${prefix}, scopes ${scopes.join(',')})`);
  console.log(`\n  ${key}\n\nStore it now: it will not be shown again.`);
}

async function list(prisma: PrismaClient) {
  const keys = await prisma.apiKey.findMany({
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      name: true,
      prefix: true,
      scopes: true,
      createdAt: true,
      lastUsedAt: true,
      revokedAt: true,
      user: { select: { username: true } },
    },
  });
  if (!keys.length) return console.log('No API keys.');
  for (const k of keys) {
    console.log(
      [
        k.id,
        k.prefix,
        k.name,
        `user=${k.user.username}`,
        `scopes=${k.scopes.join(',')}`,
        `created=${k.createdAt.toISOString()}`,
        `lastUsed=${k.lastUsedAt?.toISOString() ?? 'never'}`,
        k.revokedAt ? `REVOKED ${k.revokedAt.toISOString()}` : 'active',
      ].join('  '),
    );
  }
}

async function revoke(prisma: PrismaClient, idOrPrefix: string | undefined) {
  if (!idOrPrefix) throw new CliError('revoke needs a key id or prefix');
  const key = await prisma.apiKey.findFirst({
    where: { OR: [{ id: idOrPrefix }, { prefix: idOrPrefix }] },
    select: { id: true, name: true, prefix: true, revokedAt: true },
  });
  // The argument isn't echoed back, in case a full key was pasted.
  if (!key) throw new CliError('No API key with that id or prefix.');
  if (key.revokedAt) return console.log(`Key ${key.prefix} (${key.name}) was already revoked.`);
  await prisma.apiKey.update({ where: { id: key.id }, data: { revokedAt: new Date() } });
  console.log(`Revoked key ${key.prefix} (${key.name}).`);
}

export async function run(prisma: PrismaClient, argv: string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { name: { type: 'string' }, scopes: { type: 'string' } },
    });
  } catch {
    throw new CliError(USAGE);
  }
  const { values, positionals } = parsed;
  switch (positionals[0]) {
    case 'create':
      return create(prisma, values.name, values.scopes);
    case 'list':
      return list(prisma);
    case 'revoke':
      return revoke(prisma, positionals[1]);
    default:
      throw new CliError(USAGE);
  }
}

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new CliError('DATABASE_URL environment variable is required');
  const pool = new Pool({ connectionString });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    await run(prisma, process.argv.slice(2));
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    // Prisma messages can quote query arguments (including the hash), so print
    // only the error code for anything unexpected.
    console.error(
      err instanceof CliError
        ? err.message
        : `Failed: ${err?.code ?? err?.name ?? 'unknown error'}`,
    );
    process.exitCode = 1;
  });
}
