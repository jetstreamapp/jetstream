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

  // Prisma validation messages print the full query arguments, which can include emails and password hashes.
  // Only the explanation after the last blank line is safe, and the stack repeats the whole message.
  if (ex.name === 'PrismaClientValidationError') {
    message =
      message
        .trim()
        .split(/\n\s*\n/)
        .at(-1) ?? '';
    stack = stack
      ?.split('\n')
      .filter((line) => /^\s+at /.test(line))
      .join('\n');
  }

  return {
    type: ex.name,
    message,
    stack,
    code: typeof code === 'string' ? code : undefined,
    // The OAuth error code from the provider, such as `invalid_client`
    oauthError: typeof oauthError === 'string' ? oauthError : undefined,
    // Network failures surface as "fetch failed", with the reason only on the cause
    causeCode: typeof causeCode === 'string' ? causeCode : undefined,
  };
}
