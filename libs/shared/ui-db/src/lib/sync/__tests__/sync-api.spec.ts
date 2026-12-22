import { dataSyncV2Pull, dataSyncV2Sync } from '@jetstream/shared/data';
import { sha1Hex } from '@jetstream/shared/utils';
import { describe, expect, it, vi } from 'vitest';
import { createSyncApi } from '..';
import { createDexieInstance, getScopedDexieDbName } from '../../ui-db';

vi.mock('@jetstream/shared/data', () => ({ dataSyncV2Pull: vi.fn(), dataSyncV2Sync: vi.fn(), socketClient: {} }));

describe('createSyncApi', () => {
  it('names the account that owns the database on every request', async () => {
    const accountHash = await sha1Hex('user-a');
    const api = createSyncApi(createDexieInstance(await getScopedDexieDbName('user-a')));

    api.pull({ cursor: 3 });
    api.sync({ cursor: 3, ops: [] });

    expect(dataSyncV2Pull).toHaveBeenCalledWith({ cursor: 3, accountHash });
    expect(dataSyncV2Sync).toHaveBeenCalledWith({ cursor: 3, ops: [], accountHash });
  });

  it('refuses a database that does not belong to a user', () => {
    expect(() => createSyncApi(createDexieInstance('jetstream'))).toThrow(/not scoped to a user/);
  });
});
