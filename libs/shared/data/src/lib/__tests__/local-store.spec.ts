import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKeyValueStore } from '../key-value-store/key-value-store';
import {
  createUserLocalStore,
  getLocalStore,
  getUnscopedLocalStore,
  hasLocalStore,
  LocalStore,
  setLocalStore,
  setUnscopedLocalStore,
} from '../local-store';

vi.mock('../key-value-store/key-value-store', () => ({ createKeyValueStore: vi.fn() }));

function fakeLocalStore(name: string): LocalStore {
  return { name, ready: () => Promise.resolve() } as unknown as LocalStore;
}

describe('local-store (per-user scoping)', () => {
  beforeEach(() => {
    setLocalStore(null);
    vi.mocked(createKeyValueStore)
      .mockReset()
      .mockImplementation(({ storeName }) => fakeLocalStore(storeName ?? 'default'));
  });

  afterEach(() => {
    setLocalStore(null);
  });

  it('throws instead of silently falling back to the shared store before a user is bound', () => {
    setUnscopedLocalStore(fakeLocalStore('shared'));
    expect(hasLocalStore()).toBe(false);
    expect(() => getLocalStore()).toThrow(/has not been initialized/);
  });

  it('exposes the shared store only through the explicit un-scoped accessor', () => {
    const sharedStore = fakeLocalStore('shared');
    setUnscopedLocalStore(sharedStore);
    expect(getUnscopedLocalStore()).toBe(sharedStore);
    expect(hasLocalStore()).toBe(false);
  });

  it('creates the store scoped by a hash of the user id, without binding it', async () => {
    const fakeStore = fakeLocalStore('scoped');
    vi.mocked(createKeyValueStore).mockReturnValue(fakeStore);

    const store = await createUserLocalStore({ dbName: 'Jetstream', userId: 'user-123' });

    expect(store).toBe(fakeStore);
    expect(createKeyValueStore).toHaveBeenCalledWith({
      dbName: 'Jetstream',
      // 40 hex chars = SHA-1
      storeName: expect.stringMatching(/^u_[0-9a-f]{40}$/),
    });
    // Creation alone must not bind — the scope owner commits via setLocalStore
    expect(hasLocalStore()).toBe(false);
  });

  it('never uses the raw user id in the store name', async () => {
    const userId = 'alice@example.com';
    await createUserLocalStore({ dbName: 'Jetstream', userId });
    const [[{ storeName }]] = vi.mocked(createKeyValueStore).mock.calls;
    expect(storeName).not.toContain(userId);
  });

  it('is deterministic for the same user and distinct for different users', async () => {
    await createUserLocalStore({ dbName: 'Jetstream', userId: 'user-a' });
    await createUserLocalStore({ dbName: 'Jetstream', userId: 'user-a' });
    await createUserLocalStore({ dbName: 'Jetstream', userId: 'user-b' });
    const [[first], [second], [third]] = vi.mocked(createKeyValueStore).mock.calls;
    expect(first.storeName).toBe(second.storeName);
    expect(first.storeName).not.toBe(third.storeName);
  });

  it('binds and unbinds through setLocalStore so reads fail closed after a logout', () => {
    const store = fakeLocalStore('scoped');
    setLocalStore(store);
    expect(hasLocalStore()).toBe(true);
    expect(getLocalStore()).toBe(store);

    setLocalStore(null);
    expect(hasLocalStore()).toBe(false);
    expect(() => getLocalStore()).toThrow(/has not been initialized/);
  });
});
