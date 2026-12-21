/** @jest-environment node */
import { apiKeyMatchesHash } from '@/app/lib/apiKeyCrypto';
import { run } from '@/scripts/agent-key';

const db = {
  user: { findUnique: jest.fn(), create: jest.fn() },
  apiKey: { create: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
};
const cli = (...argv: string[]) => run(db as never, argv);
let output = '';

beforeEach(() => {
  jest.resetAllMocks();
  output = '';
  jest.spyOn(console, 'log').mockImplementation((line) => void (output += `${line}\n`));
  db.user.create.mockResolvedValue({ id: 'echo-user' });
  db.apiKey.create.mockResolvedValue({ id: 'key-1' });
});
afterEach(() => jest.restoreAllMocks());

const createArgs = ['create', '--name', 'prod', '--scopes', 'queue:read,queue:add'];

it('creates the service user, stores only the hash and prints the key once', async () => {
  db.user.findUnique.mockResolvedValue(null);
  await cli(...createArgs);

  expect(db.user.create.mock.calls[0][0].data).toEqual({
    username: 'echo_agent',
    displayName: 'Echo',
    platformRole: 'CREATOR',
  });
  const keys = output.match(/ed_[0-9a-f]{8}_\S+/g)!;
  expect(keys).toHaveLength(1);
  const { data } = db.apiKey.create.mock.calls[0][0];
  expect(data).toMatchObject({ userId: 'echo-user', scopes: ['queue:read', 'queue:add'] });
  expect(apiKeyMatchesHash(keys[0], data.keyHash)).toBe(true);
  expect(JSON.stringify(data)).not.toContain(keys[0]);
  expect(output).not.toContain(data.keyHash);
});

it.each([
  ['an owner', { id: 'u', email: null, platformRole: 'OWNER' }],
  ['a real person', { id: 'u', email: 'someone@example.com', platformRole: 'CREATOR' }],
])('refuses to issue a key when echo_agent is %s', async (_name, user) => {
  db.user.findUnique.mockResolvedValue(user);
  await expect(cli(...createArgs)).rejects.toThrow('not the service user');
  expect(db.apiKey.create).not.toHaveBeenCalled();
});

it('rejects unknown scopes before touching the database', async () => {
  await expect(cli('create', '--name', 'x', '--scopes', 'admin')).rejects.toThrow('--scopes');
  expect(db.user.findUnique).not.toHaveBeenCalled();
});

it('lists keys without reading the hash', async () => {
  db.apiKey.findMany.mockResolvedValue([]);
  await cli('list');
  expect(db.apiKey.findMany.mock.calls[0][0].select.keyHash).toBeUndefined();
});

it('revokes by id or prefix', async () => {
  db.apiKey.findFirst.mockResolvedValue({ id: 'k', name: 'prod', prefix: 'deadbeef' });
  await cli('revoke', 'deadbeef');
  expect(db.apiKey.update).toHaveBeenCalledWith({
    where: { id: 'k' },
    data: { revokedAt: expect.any(Date) },
  });
});
