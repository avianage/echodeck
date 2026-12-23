// Every line goes through redact(), so a secret can't reach the log by accident.

const KEY_PATTERN = /ed_[0-9a-f]{8}_[A-Za-z0-9_-]{43}/g;
// A Discord bot token: base64 user id, timestamp, HMAC.
const TOKEN_PATTERN = /[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}/g;
// A Telegram bot token. Telegram's URLs contain it, where ":" may be escaped.
const TELEGRAM_PATTERN = /\d{6,}(?::|%3A)[A-Za-z0-9_-]{30,}/gi;

export function redact(text, secrets = []) {
  let out = String(text);
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('[redacted]');
  }
  for (const pattern of [KEY_PATTERN, TOKEN_PATTERN, TELEGRAM_PATTERN]) {
    out = out.replace(pattern, '[redacted]');
  }
  return out;
}

/** One-line description of an error: its name and message, never its stack or request. */
export function describe(err) {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

export function createLogger({ secrets = [], write = (line) => process.stdout.write(line) } = {}) {
  const emit = (level, message) =>
    write(`${new Date().toISOString()} ${level} ${redact(message, secrets)}\n`);
  return {
    info: (message) => emit('info', message),
    warn: (message) => emit('warn', message),
    error: (message) => emit('error', message),
  };
}
