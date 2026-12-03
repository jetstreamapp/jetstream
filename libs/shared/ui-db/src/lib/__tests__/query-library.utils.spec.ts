import { describe, expect, it } from 'vitest';
import { normalizeFolder } from '../query-library.utils';

describe('query library folders', () => {
  it('trims folder names and treats an empty name as no folder', () => {
    expect(normalizeFolder('  Data cleanup ')).toBe('Data cleanup');
    expect(normalizeFolder('   ')).toBeNull();
    expect(normalizeFolder(undefined)).toBeNull();
  });
});
