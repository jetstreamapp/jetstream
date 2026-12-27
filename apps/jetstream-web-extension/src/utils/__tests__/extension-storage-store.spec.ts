import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createExtensionStorageStore } from '../extension-storage-store';

const storageArea = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), remove: vi.fn(), clear: vi.fn() }));

vi.mock('webextension-polyfill', () => ({ default: { storage: { local: storageArea } } }));

describe('createExtensionStorageStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('uses the key as is, without a prefix', async () => {
    storageArea.get.mockResolvedValue({ 'USER:PREFERENCES': { colorScheme: 'dark' } });
    const store = createExtensionStorageStore();

    expect(await store.getItem('USER:PREFERENCES')).toEqual({ colorScheme: 'dark' });
    expect(storageArea.get).toHaveBeenCalledWith('USER:PREFERENCES');

    await store.setItem('USER:PREFERENCES', { colorScheme: 'light' });
    expect(storageArea.set).toHaveBeenCalledWith({ 'USER:PREFERENCES': { colorScheme: 'light' } });
  });

  test('returns null for a missing item', async () => {
    storageArea.get.mockResolvedValue({});
    expect(await createExtensionStorageStore().getItem('missing')).toBeNull();
  });
});
