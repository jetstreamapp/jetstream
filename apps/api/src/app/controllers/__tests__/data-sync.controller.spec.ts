/**
 * Coverage for the data-sync push body schema shared by the web, desktop and browser-extension mounts:
 *  - the record-count cap is enforced on the raw array before per-record validation
 *  - the total serialized size cap is enforced on the raw array
 *  - a missing hashedKey is still backfilled for older clients
 * and for the check that a v2 sync comes from a local database owned by the signed in account,
 * and for which records a v1 push announces to the user's other clients.
 */
import { MAX_SYNC_PUSH_LENGTH, MAX_SYNC_RECORD_DATA_LENGTH, MAX_SYNC_RECORDS_PER_PUSH, PullResponse } from '@jetstream/types';
import crypto from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as userSyncDbService from '../../db/data-sync.db';
import { emitRecordSyncEventsToOtherClients } from '../../services/data-sync-broadcast.service';
import { handlePullV2, handlePush, handleSyncV2, routeDefinition, SyncRecordOperationSchemaFillHashedKey } from '../data-sync.controller';

vi.mock('@jetstream/api-config', () => ({
  ENV: { ENVIRONMENT: 'test', CI: false },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  getLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  errorTracker: { error: vi.fn(), warn: vi.fn(), critical: vi.fn(), info: vi.fn() },
  prisma: {},
}));
vi.mock('@jetstream/prisma', () => ({ Prisma: {} }));
vi.mock('../../services/data-sync-broadcast.service', () => ({ emitRecordSyncEventsToOtherClients: vi.fn() }));
vi.mock('../../utils/access-profile.utils', () => ({ assertHistorySyncAllowed: vi.fn() }));
vi.mock('../../utils/response.handlers', () => ({ sendJson: vi.fn() }));

const makeRecord = (index: number, overrides: Record<string, unknown> = {}) => ({
  type: 'create',
  key: `qh_${index}`,
  entity: 'query_history',
  orgId: 'org-1',
  data: { soql: 'SELECT Id FROM Account' },
  createdAt: '2026-05-10T12:00:00Z',
  updatedAt: '2026-05-10T12:00:00Z',
  ...overrides,
});

describe('SyncRecordOperationSchemaFillHashedKey', () => {
  it('backfills hashedKey from the key for older clients', () => {
    const result = SyncRecordOperationSchemaFillHashedKey.safeParse([makeRecord(1)]);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data[0].hashedKey).toBe(crypto.createHash('SHA1').update('qh_1').digest('hex'));
    }
  });

  it('rejects more than MAX_SYNC_RECORDS_PER_PUSH records', () => {
    const records = Array.from({ length: MAX_SYNC_RECORDS_PER_PUSH + 1 }, (_, index) => makeRecord(index));

    const result = SyncRecordOperationSchemaFillHashedKey.safeParse(records);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0].message).toContain(`${MAX_SYNC_RECORDS_PER_PUSH}`);
    }
  });

  it('rejects a push whose total serialized size exceeds MAX_SYNC_PUSH_LENGTH', () => {
    const records = Array.from({ length: 11 }, (_, index) =>
      makeRecord(index, { data: { soql: 'x'.repeat(MAX_SYNC_RECORD_DATA_LENGTH - 100) } }),
    );
    expect(JSON.stringify(records).length).toBeGreaterThan(MAX_SYNC_PUSH_LENGTH);

    expect(SyncRecordOperationSchemaFillHashedKey.safeParse(records).success).toBe(false);
  });

  it('rejects a single record whose data exceeds MAX_SYNC_RECORD_DATA_LENGTH', () => {
    const record = makeRecord(1, { data: { soql: 'x'.repeat(MAX_SYNC_RECORD_DATA_LENGTH) } });

    // Per-record validation runs inside the transform, so the failure surfaces as a thrown ZodError
    // (createRoute uses .parse, which turns it into a 400 either way)
    expect(() => SyncRecordOperationSchemaFillHashedKey.parse([record])).toThrow(/maximum serialized size/);
  });
});

describe('v2 sync account check', () => {
  const USER_ID = 'user-b';
  const ownHash = crypto.createHash('sha256').update(USER_ID).digest('hex');
  const otherHash = crypto.createHash('sha256').update('user-a').digest('hex');
  const response = { results: [], changes: [], cursor: 0, hasMore: false, resetRequired: false };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(userSyncDbService, 'pullV2').mockResolvedValue(response);
    vi.spyOn(userSyncDbService, 'syncV2').mockResolvedValue(response);
  });

  const pull = (accountHash?: string) =>
    handlePullV2({ userId: USER_ID, ...routeDefinition.pullV2.validators.query.parse({ cursor: '0', accountHash }) });
  const sync = (accountHash?: string) =>
    handleSyncV2({
      userId: USER_ID,
      body: routeDefinition.syncV2.validators.body.parse({ cursor: 0, ops: [], accountHash }),
      origin: { sessionId: 'session' },
    });

  it.each([
    ['the signed in account', ownHash],
    ['an older client that does not name an account', undefined],
  ])('accepts a sync from %s', async (_label, accountHash) => {
    await expect(pull(accountHash)).resolves.toEqual(response);
    await expect(sync(accountHash)).resolves.toEqual(response);
  });

  it('refuses a sync for a different account without reading or writing anything', async () => {
    await expect(pull(otherHash)).rejects.toMatchObject({ status: 403 });
    await expect(sync(otherHash)).rejects.toMatchObject({ status: 403 });
    expect(userSyncDbService.pullV2).not.toHaveBeenCalled();
    expect(userSyncDbService.syncV2).not.toHaveBeenCalled();
  });
});

describe('handlePush', () => {
  const origin = { deviceId: 'device-1' };
  const query = routeDefinition.push.validators.query.parse({ clientId: '11111111-1111-4111-8111-111111111111' });
  const response = {
    records: [{ hashedKey: 'pushed' }, { hashedKey: 'changed-earlier' }],
    hasMore: false,
    updatedAt: new Date(),
    lastKey: null,
  } as unknown as PullResponse;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('announces only the records the push changed', async () => {
    vi.spyOn(userSyncDbService, 'syncRecordChanges').mockResolvedValue({ response, changedHashedKeys: ['pushed'] });

    await expect(handlePush({ userId: 'user-a', records: [], query, origin })).resolves.toBe(response);

    expect(emitRecordSyncEventsToOtherClients).toHaveBeenCalledExactlyOnceWith(
      origin,
      expect.objectContaining({ userId: 'user-a', data: { hashedKeys: ['pushed'] } }),
    );
  });

  it('announces nothing when the push changed nothing', async () => {
    vi.spyOn(userSyncDbService, 'syncRecordChanges').mockResolvedValue({ response, changedHashedKeys: [] });

    await handlePush({ userId: 'user-a', records: [], query, origin });

    expect(emitRecordSyncEventsToOtherClients).not.toHaveBeenCalled();
  });

  it('accepts the cursor a client sends after its cursor was moved back to the start', () => {
    const updatedAt = userSyncDbService.SYNC_CURSOR_START.toISOString();
    expect(routeDefinition.push.validators.query.parse({ clientId: query.clientId, updatedAt }).updatedAt).toEqual(new Date(0));
    expect(routeDefinition.pull.validators.query.parse({ updatedAt }).updatedAt).toEqual(new Date(0));
  });
});
