import { pino, type DestinationStream, type Logger } from 'pino';

/** Strip API keys and key-bearing query strings from arbitrary text. */
export function redactSecrets(text: string): string {
  return text
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(:\/\/[^\s:/@]*:)[^\s@/]+@/g, '$1[REDACTED]@')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/(api[_-]?key["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]');
}

export const REDACT_PATHS = [
  'apiKey',
  '*.apiKey',
  'GEMINI_API_KEY',
  '*.GEMINI_API_KEY',
  'authorization',
  '*.authorization',
  'headers.authorization',
  'headers["x-goog-api-key"]',
  '*.headers["x-goog-api-key"]',
  'DATABASE_URL',
  '*.DATABASE_URL',
  'DATABASE_URL_OWNER',
  '*.DATABASE_URL_OWNER',
];

export function createLogger(level: string, destination?: DestinationStream): Logger {
  return pino(
    { name: 'llm', level, redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } },
    destination,
  );
}
