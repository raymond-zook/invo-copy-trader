import pino from 'pino';

/** Keys that must never appear in logs, at any depth handled by pino redaction. */
const REDACT = [
  'password', '*.password', 'token', '*.token', 'refreshToken', '*.refreshToken',
  'accessToken', '*.accessToken', 'privateKey', '*.privateKey', 'agentKey', '*.agentKey',
  'authorization', '*.authorization', 'headers.authorization', 'req.headers.authorization',
  'req.headers.cookie', 'cookie', '*.cookie', 'secret', '*.secret', 'MASTER_KEY',
];

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  redact: { paths: REDACT, censor: '[REDACTED]' },
  base: { svc: process.env.SERVICE_NAME ?? 'copytrader' },
  timestamp: pino.stdTimeFunctions.isoTime,
});

export type Logger = typeof logger;

/** Strip anything that looks like a JWT or hex private key from free text before logging/storing. */
export function scrubSecrets(text: string): string {
  return text
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[JWT]')
    .replace(/0x[0-9a-fA-F]{64}/g, '[HEX64]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer [REDACTED]')
    .replace(/bot\d+:[A-Za-z0-9_-]{20,}/g, 'bot[REDACTED]');
}
