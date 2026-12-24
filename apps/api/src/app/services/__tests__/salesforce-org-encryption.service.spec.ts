import { errorTracker } from '@jetstream/api-config';
import { EXPIRED_TOKEN_PLACEHOLDER } from '@jetstream/shared/constants';
import { decryptString, encryptString } from '@jetstream/shared/node-utils';
import { Mock, vi } from 'vitest';
import { decryptAccessToken, encryptAccessToken } from '../salesforce-org-encryption.service';

vi.mock('@jetstream/shared/node-utils', () => ({
  encryptString: vi.fn(),
  decryptString: vi.fn(),
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: {
    JWT_ENCRYPTION_KEY: 'test-jwt-key',
    SFDC_ENCRYPTION_KEY: 'test-master-key',
    SFDC_ENCRYPTION_CACHE_MAX_ENTRIES: 10000,
    SFDC_ENCRYPTION_CACHE_TTL_MS: 3600000,
    SFDC_ENCRYPTION_ITERATIONS: 10000,
  },
  logger: { error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  errorTracker: { error: vi.fn(), warn: vi.fn(), critical: vi.fn(), info: vi.fn() },
  DbCacheProvider: vi.fn().mockImplementation(function () {
    this.saveAsync = vi.fn().mockResolvedValue(null);
    this.getAsync = vi.fn().mockResolvedValue(null);
    this.removeAsync = vi.fn().mockResolvedValue(null);
  }),
}));

describe('salesforce-org-encryption.service', () => {
  const userId = 'user123';
  const accessToken = 'access-token';
  const refreshToken = 'refresh-token';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('encryptAccessToken', () => {
    it('should encrypt tokens and return v2 format', async () => {
      // Mock encryptString to return a predictable value
      (encryptString as Mock).mockReturnValue('encrypted-data');

      const result = await encryptAccessToken({ accessToken, refreshToken, userId });

      // Should match v2:salt:encryptedData format
      const parts = result.split(':');
      expect(parts[0]).toBe('v2');
      expect(parts[2]).toBe('encrypted-data');
      expect(parts[1]).toBeDefined();
      expect(result.startsWith('v2:')).toBe(true);

      // Should call encryptString with correct data
      expect(encryptString).toHaveBeenCalledWith(`${accessToken} ${refreshToken}`, expect.any(String));
    });
  });

  describe('decryptAccessToken', () => {
    it('should decrypt v2 tokens and return access/refresh tokens', async () => {
      // Prepare a v2 token
      const salt = 'test-salt';
      const encryptedData = 'encrypted-data';
      const encryptedAccessToken = `v2:${salt}:${encryptedData}`;

      // Mock decryptString to return the original tokens
      (decryptString as Mock).mockReturnValue(`${accessToken} ${refreshToken}`);

      const result = await decryptAccessToken({ encryptedAccessToken, userId });

      expect(result).toEqual([accessToken, refreshToken]);
      expect(decryptString).toHaveBeenCalledWith(encryptedData, expect.any(String));
    });

    // v1 values were encrypted with the connected app's consumer secret and can no longer be read
    it('should return ["invalid", "invalid"] for a v1 token without attempting to decrypt it', async () => {
      (decryptString as Mock).mockReturnValue(`${accessToken} ${refreshToken}`);

      const result = await decryptAccessToken({ encryptedAccessToken: 'legacy-encrypted-token', userId });

      expect(result).toEqual(['invalid', 'invalid']);
      expect(decryptString).not.toHaveBeenCalled();
    });

    it('should not report a v1 token to the error tracker', async () => {
      await decryptAccessToken({ encryptedAccessToken: 'legacy-encrypted-token', userId });

      expect(errorTracker.error).not.toHaveBeenCalled();
    });

    it('should return ["invalid", "invalid"] if decryption fails', async () => {
      // v2 format but decryptString throws
      (decryptString as Mock).mockImplementation(() => {
        throw new Error('decryption failed');
      });

      const encryptedAccessToken = `v2:test-salt:encrypted-data`;
      const result = await decryptAccessToken({ encryptedAccessToken, userId });

      expect(result).toEqual(['invalid', 'invalid']);
      expect(errorTracker.error).toHaveBeenCalledTimes(1);
    });

    it('should throw error for invalid v2 format', async () => {
      const encryptedAccessToken = `v2:missingparts`;

      const result = await decryptAccessToken({ encryptedAccessToken, userId });

      expect(result).toEqual(['invalid', 'invalid']);
    });

    it('should return ["invalid", "invalid"] without alerting for the expired-org sentinel', async () => {
      const result = await decryptAccessToken({ encryptedAccessToken: EXPIRED_TOKEN_PLACEHOLDER, userId });

      expect(result).toEqual(['invalid', 'invalid']);
      expect(decryptString).not.toHaveBeenCalled();
      expect(errorTracker.error).not.toHaveBeenCalled();
    });
  });
});
