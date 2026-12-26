/**
 * Random (v4) UUID for code that can run in a browser. Node-only code should use `randomUUID` from `node:crypto`.
 *
 * Browsers only define `crypto.randomUUID` on secure origins, and self-hosted instances can be served over plain
 * http, so fall back to building one from `crypto.getRandomValues`, which is available everywhere.
 */
export function generateUuid(): string {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 9562 variant
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
