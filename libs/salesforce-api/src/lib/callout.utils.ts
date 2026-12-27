/** Bulk API v1 reports session-auth failures as HTTP 400 with an XML body instead of a 401 */
export const BULK_XML_AUTH_ERROR_REGEX = /<exceptionCode>InvalidSessionId<\/exceptionCode>/;

/**
 * Whether a request body is a one-shot stream that is gone once the first attempt has started sending it.
 * Strings, buffers, blobs and form data can be sent again, so they are deliberately not matched here: only the
 * stream types that cannot be rewound change how a retry behaves.
 */
export function isConsumableStreamBody(body: unknown): boolean {
  if (!body || typeof body !== 'object') {
    return false;
  }
  const candidate = body as { getReader?: unknown; pipe?: unknown; [Symbol.asyncIterator]?: unknown };
  return (
    typeof candidate.getReader === 'function' ||
    typeof candidate.pipe === 'function' ||
    typeof candidate[Symbol.asyncIterator] === 'function'
  );
}
