import { createHash } from 'node:crypto';

/**
 * The raw session id is the session store's primary key and one half of the session credential
 * (the browser presents it inside a secret-signed cookie). Logging it would copy that key into
 * lower-trust log sinks, so we log a stable SHA-256 prefix instead: irreversible, but still lets us
 * correlate all requests within a single session for debugging.
 */
export function hashSessionId(sessionId?: unknown): string | undefined {
  return typeof sessionId === 'string' && sessionId ? createHash('sha256').update(sessionId).digest('hex').slice(0, 16) : undefined;
}
