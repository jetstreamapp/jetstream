/**
 * Removes secrets from URLs before they reach the server logs or the error tracker. Both use the rules in this file, so a
 * new secret parameter or path segment only has to be added here.
 */

export const REDACTED_PATH_SEGMENT = '[REDACTED]';

/**
 * Path segments that are secret:
 * - The team invitation token, a bearer credential (`/api/teams/:teamId/invitations/:token/verify|accept`). A segment after
 *   `/invitations/` that is followed by a further segment is always that token - the id routes (`/invitations/:id`) end at
 *   the id and are left readable.
 * - The session id, which is the session store's key (`/api/teams/:teamId/sessions/:sessionId`), see `hashSessionId`.
 */
const SECRET_PATH_SEGMENT_REGEX = /(\/invitations\/)[^/?#]+(?=\/)|(\/sessions\/)[^/?#\s"']+/gi;

/**
 * Query-string parameters whose VALUES are redacted. These carry OAuth credentials (`code` is a single-use authorization
 * code), CSRF/session state, session ids (`cursorId` pages the team session list by session id), or PII payloads (`data`
 * on the oauth-link flow). Path and non-sensitive params stay intact for debugging.
 */
const REDACTED_URL_PARAMS = [
  'code',
  'state',
  'token',
  'data',
  'access_token',
  'refresh_token',
  'id_token',
  'client_secret',
  'cursorId',
  'sessionId',
  'sid',
];

/** Parameters that hold a URL of their own, whose query string can carry the same secrets (team invitation links do) */
const NESTED_URL_PARAMS = ['redirectUrl', 'returnUrl'];

/**
 * Redact secrets carried in a URL's path (query-string secrets are handled by `sanitizeUrl`). Returns the input
 * unchanged when there is nothing to redact. Works on a path, a full URL or any string that embeds one.
 */
export function redactUrlPathSecrets(url: string): string {
  return url.replace(
    SECRET_PATH_SEGMENT_REGEX,
    (_match, invitationsPrefix?: string, sessionsPrefix?: string) => `${invitationsPrefix ?? sessionsPrefix}${REDACTED_PATH_SEGMENT}`,
  );
}

/**
 * Redact known-sensitive query parameter values and secret path segments (see `redactUrlPathSecrets`)
 * from a URL while preserving the rest of the path and any other params. Returns the input byte-for-byte
 * when there is nothing to redact, so untouched URLs are never re-encoded; only mutated URLs are re-serialized.
 */
export function sanitizeUrl(rawUrl: string): string;
export function sanitizeUrl(rawUrl?: string): string | undefined;
export function sanitizeUrl(rawUrl?: string): string | undefined {
  // One level of nesting only: this runs on every request before any rate limiting, so the work must not grow with
  // how deeply a caller nests URLs
  return rawUrl ? redactUrlSecrets(rawUrl, NESTED_URL_PARAMS) : rawUrl;
}

/** Matches from the `?` on, so text without a query string costs a single scan */
const QUERY_STRING_IN_TEXT_REGEX = /\?[^\s"'<>]+/g;

/** Redact the same secrets as `sanitizeUrl` from every URL that appears in free text, such as an error message */
export function redactUrlSecretsInText(text: string): string {
  return redactUrlPathSecrets(text).replace(QUERY_STRING_IN_TEXT_REGEX, (queryString) => sanitizeUrl(queryString));
}

function redactUrlSecrets(rawUrl: string, nestedUrlParams: readonly string[]): string {
  const url = redactUrlPathSecrets(rawUrl);
  const queryIndex = url.indexOf('?');
  if (queryIndex === -1) {
    return url;
  }
  const params = new URLSearchParams(url.slice(queryIndex + 1));
  let mutated = false;
  for (const param of REDACTED_URL_PARAMS) {
    if (params.has(param)) {
      params.set(param, 'REDACTED');
      mutated = true;
    }
  }
  for (const param of nestedUrlParams) {
    const nestedUrls = params.getAll(param);
    const redactedUrls = nestedUrls.map((nestedUrl) => redactUrlSecrets(nestedUrl, []));
    if (redactedUrls.some((redactedUrl, i) => redactedUrl !== nestedUrls[i])) {
      params.delete(param);
      redactedUrls.forEach((redactedUrl) => params.append(param, redactedUrl));
      mutated = true;
    }
  }
  return mutated ? `${url.slice(0, queryIndex)}?${params.toString()}` : url;
}
