import { getRedactedDatabaseMessage, isSqlQueryError } from '@jetstream/prisma';

/**
 * Picks the fields of an unexpected error that are safe to log. The error itself is never logged whole: OAuth
 * errors carry the provider's response or token claims in `cause`.
 */
export function getLoggableError(ex: unknown) {
  if (!(ex instanceof Error)) {
    return { type: typeof ex, message: 'A non-Error value was thrown' };
  }
  const { code, error: directError } = ex as Error & { code?: unknown; error?: unknown };
  const { code: causeCode, error: causeError } = (ex.cause ?? {}) as { code?: unknown; error?: unknown };
  // Team OIDC sign-in wraps the provider's error, which leaves the OAuth error code on the cause
  const oauthError = directError ?? causeError;
  let { message, stack } = ex;

  // Database errors can quote row values (emails, hashes) in their message, and the stack repeats the message
  const redactedMessage = getRedactedDatabaseMessage(ex);
  if (redactedMessage) {
    stack = stack
      ?.replace(message, '')
      .split('\n')
      .filter((line) => /^\s+at /.test(line))
      .join('\n');
    message = redactedMessage;
  }

  return {
    type: ex.name,
    message,
    stack,
    code: isSqlQueryError(ex) ? ex.sqlState : typeof code === 'string' ? code : undefined,
    constraint: isSqlQueryError(ex) ? ex.constraint : undefined,
    // The OAuth error code from the provider, such as `invalid_client`
    oauthError: typeof oauthError === 'string' ? oauthError : undefined,
    // Network failures surface as "fetch failed", with the reason only on the cause
    causeCode: typeof causeCode === 'string' ? causeCode : undefined,
  };
}
