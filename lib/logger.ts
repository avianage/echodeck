import pino from 'pino';

export const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  base: {
    service: 'echodeck',
    env: process.env.NODE_ENV,
  },
  // Safety net: credentials must never reach the logs, even if a request,
  // headers object or HTTP client error is logged by mistake. Matching is
  // case-sensitive, hence both spellings.
  redact: {
    paths: [
      'authorization',
      'Authorization',
      'apiKey',
      'keyHash',
      '*.authorization',
      '*.Authorization',
      '*.apiKey',
      '*.keyHash',
      '*.cookie',
      '*["x-bot-secret"]',
      '*.headers.authorization',
      '*.headers.Authorization',
      '*.headers.cookie',
      '*.headers["x-bot-secret"]',
      '*.config.headers.authorization',
      '*.config.headers.Authorization',
    ],
    censor: '[REDACTED]',
  },
  ...(process.env.NODE_ENV === 'development' && {
    transport: {
      target: 'pino-pretty',
      options: {
        colorize: true,
      },
    },
  }),
});
