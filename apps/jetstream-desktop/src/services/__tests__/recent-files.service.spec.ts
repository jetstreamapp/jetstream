import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { scopeRecentFilesToUser } from '../recent-files.service';

const mocks = vi.hoisted(() => ({
  appData: {} as Record<string, unknown>,
  clearRecentDocuments: vi.fn(),
}));

vi.mock('../../utils/utils', () => ({ clearRecentDocuments: mocks.clearRecentDocuments }));
vi.mock('../persistence.service', () => ({
  getAppData: () => mocks.appData,
  setAppData: (appData: Record<string, unknown>) => {
    mocks.appData = appData;
  },
}));

const hashOf = (userId: string) => createHash('sha256').update(userId).digest('hex');

describe('scopeRecentFilesToUser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.appData = { deviceId: 'device-1' };
  });

  it('keeps the existing recent files for an install that predates ownership, and records who they belong to', () => {
    scopeRecentFilesToUser('user-a');

    expect(mocks.clearRecentDocuments).not.toHaveBeenCalled();
    expect(mocks.appData).toEqual({ deviceId: 'device-1', recentFilesOwner: hashOf('user-a') });
  });

  it('keeps the recent files when the same account signs back in', () => {
    mocks.appData = { deviceId: 'device-1', recentFilesOwner: hashOf('user-a') };

    scopeRecentFilesToUser('user-a');

    expect(mocks.clearRecentDocuments).not.toHaveBeenCalled();
  });

  it('starts a different account with an empty list instead of the previous account’s exports', () => {
    mocks.appData = { deviceId: 'device-1', recentFilesOwner: hashOf('user-a') };

    scopeRecentFilesToUser('user-b');

    expect(mocks.clearRecentDocuments).toHaveBeenCalledTimes(1);
    expect(mocks.appData).toMatchObject({ recentFilesOwner: hashOf('user-b') });
  });

  it('does not keep the raw account id on disk', () => {
    scopeRecentFilesToUser('user-a');

    expect(JSON.stringify(mocks.appData)).not.toContain('user-a');
  });

  it('clears only once when the new account signs in again', () => {
    mocks.appData = { deviceId: 'device-1', recentFilesOwner: hashOf('user-a') };

    scopeRecentFilesToUser('user-b');
    scopeRecentFilesToUser('user-b');

    expect(mocks.clearRecentDocuments).toHaveBeenCalledTimes(1);
  });
});
