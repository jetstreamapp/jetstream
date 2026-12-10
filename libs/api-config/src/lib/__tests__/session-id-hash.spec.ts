import { describe, expect, it } from 'vitest';
import { hashSessionId } from '../session-id-hash';

describe('hashSessionId', () => {
  it('returns a stable, irreversible 16-char hash that is not the raw id', () => {
    const sessionId = 'AdrCGLHhS9zNNlqcjHMVJlm9dFI5inn2';
    const hashed = hashSessionId(sessionId);
    expect(hashed).toMatch(/^[0-9a-f]{16}$/);
    expect(hashed).not.toBe(sessionId);
    // deterministic so requests within one session still correlate
    expect(hashSessionId(sessionId)).toBe(hashed);
  });

  it('produces different hashes for different session ids', () => {
    expect(hashSessionId('session-a')).not.toBe(hashSessionId('session-b'));
  });

  it('omits empty and malformed session IDs', () => {
    expect(hashSessionId(undefined)).toBeUndefined();
    expect(hashSessionId('')).toBeUndefined();
    expect(hashSessionId({})).toBeUndefined();
  });
});
