import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateUuid } from '../uuid';

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('generateUuid', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns a unique v4 uuid', () => {
    expect(generateUuid()).toMatch(UUID_V4_REGEX);
    expect(generateUuid()).not.toBe(generateUuid());
  });

  describe('when crypto.randomUUID is unavailable (insecure origin)', () => {
    function stubInsecureCrypto(fillByte?: number) {
      const { crypto: realCrypto } = globalThis;
      vi.stubGlobal('crypto', {
        getRandomValues: (array: Uint8Array<ArrayBuffer>) =>
          fillByte === undefined ? realCrypto.getRandomValues(array) : array.fill(fillByte),
      });
    }

    it('returns a unique v4 uuid', () => {
      stubInsecureCrypto();
      const uuids = Array.from({ length: 100 }, () => generateUuid());
      uuids.forEach((uuid) => expect(uuid).toMatch(UUID_V4_REGEX));
      expect(new Set(uuids).size).toBe(uuids.length);
    });

    it('sets only the version and variant bits', () => {
      stubInsecureCrypto(0x00);
      expect(generateUuid()).toBe('00000000-0000-4000-8000-000000000000');
      vi.unstubAllGlobals();
      stubInsecureCrypto(0xff);
      expect(generateUuid()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
    });
  });
});
