/** @jest-environment node */
import pino from 'pino';

jest.mock('pino', () => jest.fn(() => ({})));

it('redacts credentials from log output', () => {
  jest.requireActual('@/lib/logger');
  const options = (pino as unknown as jest.Mock).mock.calls[0][0];

  let output = '';
  const realPino = jest.requireActual('pino');
  const log = realPino(options, { write: (line: string) => (output += line) });
  const secret = 'ed_deadbeef_topsecret';

  log.info({ authorization: secret, apiKey: secret, keyHash: secret }, 'top level');
  log.info(
    { headers: { authorization: secret, cookie: secret, 'x-bot-secret': secret } },
    'headers',
  );
  log.info({ req: { headers: { Authorization: secret } } }, 'request');
  const err = Object.assign(new Error('http failed'), {
    config: { headers: { Authorization: secret } },
  });
  log.error({ err }, 'client error');

  expect(output).toContain('[REDACTED]');
  expect(output).toContain('http failed');
  expect(output).not.toContain(secret);
});
