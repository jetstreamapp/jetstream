import { genericRequest, query } from '@jetstream/shared/data';
import type { SalesforceOrgUi, TraceFlagRecord } from '@jetstream/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clampTraceFlagDurationMinutes,
  createDebugLevel,
  getTraceFlagDates,
  isUserTraceFlag,
  MAX_TRACE_FLAG_DURATION_MINUTES,
  resolveTraceFlagLogType,
  upsertTraceFlag,
} from '../shared-ui-data-utils';
import {
  escapeSoqlLikeValue,
  getAllTraceFlagsQuery,
  getAutomatedProcessUserQuery,
  getDebugLevelQuery,
  getTraceFlagForEntityQuery,
  searchActiveUsersQuery,
} from '../shared-ui-query-utils';

vi.mock('@jetstream/shared/data', () => ({
  describeSObject: vi.fn(),
  genericRequest: vi.fn(),
  query: vi.fn(),
}));

const mockedGenericRequest = vi.mocked(genericRequest);
const mockedQuery = vi.mocked(query);

const CURRENT_USER_ID = '005000000000001AAA';
const OTHER_USER_ID = '005000000000002AAA';

const org = { uniqueId: 'org-1', userId: CURRENT_USER_ID } as SalesforceOrgUi;

function mockQueryRecords(records: unknown[]) {
  mockedQuery.mockResolvedValueOnce({ queryResults: { records } } as unknown as Awaited<ReturnType<typeof query>>);
}

describe('trace flag queries', () => {
  it('builds the all trace flags query', () => {
    expect(getAllTraceFlagsQuery()).toBe(
      "SELECT Id, TracedEntityId, LogType, DebugLevelId, DebugLevel.DeveloperName, StartDate, ExpirationDate, TracedEntity.Name, TracedEntity.Type FROM TraceFlag WHERE LogType IN ('USER_DEBUG', 'DEVELOPER_LOG') ORDER BY ExpirationDate DESC",
    );
  });

  it('builds the per-entity trace flag lookup query', () => {
    expect(getTraceFlagForEntityQuery(OTHER_USER_ID, 'USER_DEBUG')).toBe(
      `SELECT Id, TracedEntityId, LogType, DebugLevelId, StartDate, ExpirationDate FROM TraceFlag WHERE TracedEntityId = '${OTHER_USER_ID}' AND LogType = 'USER_DEBUG' ORDER BY ExpirationDate DESC LIMIT 1`,
    );
  });

  it('includes the newer debug level categories', () => {
    const soql = getDebugLevelQuery();
    expect(soql).toContain('MasterLabel');
    expect(soql).toContain('Nba');
    expect(soql).toContain('DataAccess');
  });

  it('builds the automated process user query', () => {
    expect(getAutomatedProcessUserQuery()).toBe("SELECT Id, Name, Username FROM User WHERE UserType = 'AutomatedProcess' LIMIT 1");
  });
});

describe('searchActiveUsersQuery', () => {
  it('returns active users without a name filter when the search term is empty', () => {
    expect(searchActiveUsersQuery('  ')).toBe(
      'SELECT Id, Name, Username, Profile.Name FROM User WHERE IsActive = true ORDER BY Name ASC LIMIT 50',
    );
  });

  it('filters by name or username', () => {
    expect(searchActiveUsersQuery('jane')).toBe(
      "SELECT Id, Name, Username, Profile.Name FROM User WHERE IsActive = true AND (Name LIKE '%jane%' OR Username LIKE '%jane%') ORDER BY Name ASC LIMIT 50",
    );
  });

  it('escapes quotes, wildcards and backslashes so they match literally', () => {
    expect(searchActiveUsersQuery("o'b_100%\\")).toBe(
      "SELECT Id, Name, Username, Profile.Name FROM User WHERE IsActive = true AND (Name LIKE '%o\\'b\\_100\\%\\\\%' OR Username LIKE '%o\\'b\\_100\\%\\\\%') ORDER BY Name ASC LIMIT 50",
    );
  });

  it('escapeSoqlLikeValue prefixes special characters with a backslash', () => {
    expect(escapeSoqlLikeValue("a'b%c_d\\e")).toBe("a\\'b\\%c\\_d\\\\e");
  });
});

describe('trace flag rules', () => {
  it('forces USER_DEBUG when tracing another user', () => {
    expect(resolveTraceFlagLogType(org, OTHER_USER_ID)).toBe('USER_DEBUG');
    expect(resolveTraceFlagLogType(org, OTHER_USER_ID, 'DEVELOPER_LOG')).toBe('USER_DEBUG');
  });

  it('defaults to DEVELOPER_LOG for the current user but respects an explicit log type', () => {
    expect(resolveTraceFlagLogType(org, CURRENT_USER_ID)).toBe('DEVELOPER_LOG');
    expect(resolveTraceFlagLogType(org, CURRENT_USER_ID, 'USER_DEBUG')).toBe('USER_DEBUG');
  });

  it('caps the duration at 24 hours and guards invalid values', () => {
    expect(clampTraceFlagDurationMinutes(30)).toBe(30);
    expect(clampTraceFlagDurationMinutes(MAX_TRACE_FLAG_DURATION_MINUTES)).toBe(1440);
    expect(clampTraceFlagDurationMinutes(5000)).toBe(1440);
    expect(clampTraceFlagDurationMinutes(0)).toBe(1);
    expect(clampTraceFlagDurationMinutes(Number.NaN)).toBe(1);
  });

  it('starts now and expires after the capped duration', () => {
    const now = new Date('2026-11-28T10:00:00.000Z');
    const { startDate, expirationDate } = getTraceFlagDates(48 * 60, now);
    expect(startDate).toEqual(now);
    expect(expirationDate.toISOString()).toBe('2026-11-29T10:00:00.000Z');
    expect(getTraceFlagDates(180, now).expirationDate.toISOString()).toBe('2026-11-28T13:00:00.000Z');
  });

  it('only treats user debug/developer log flags on users as user trace flags', () => {
    const baseTraceFlag: TraceFlagRecord = {
      Id: '7tf1',
      TracedEntityId: OTHER_USER_ID,
      LogType: 'USER_DEBUG',
      DebugLevelId: '7dl1',
      StartDate: null,
      ExpirationDate: '2026-11-28T10:00:00.000+0000',
      TracedEntity: { Name: 'Jane Doe', Type: 'User' },
    };
    expect(isUserTraceFlag(baseTraceFlag)).toBe(true);
    expect(isUserTraceFlag({ ...baseTraceFlag, LogType: 'CLASS_TRACING' })).toBe(false);
    expect(isUserTraceFlag({ ...baseTraceFlag, TracedEntity: { Name: 'MyClass', Type: 'ApexClass' } })).toBe(false);
  });
});

describe('upsertTraceFlag', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));
    mockedGenericRequest.mockReset();
    mockedQuery.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('updates an existing flag for the same entity and log type instead of creating an overlapping one', async () => {
    mockQueryRecords([{ Id: '7tfExisting' }]);
    mockedGenericRequest.mockResolvedValueOnce(undefined);

    const results = await upsertTraceFlag(org, { tracedEntityId: OTHER_USER_ID, debugLevelId: '7dl1', durationMinutes: 60 });

    expect(mockedQuery).toHaveBeenCalledWith(org, getTraceFlagForEntityQuery(OTHER_USER_ID, 'USER_DEBUG'), true);
    expect(mockedGenericRequest).toHaveBeenCalledTimes(1);
    const [, payload] = mockedGenericRequest.mock.calls[0];
    expect(payload.method).toBe('PATCH');
    expect(payload.isTooling).toBe(true);
    expect(payload.url).toBe('/tooling/sobjects/TraceFlag/7tfExisting');
    expect(payload.body).toEqual({
      DebugLevelId: '7dl1',
      StartDate: expect.any(String),
      ExpirationDate: expect.any(String),
    });
    expect(new Date(payload.body.ExpirationDate).getTime() - new Date(payload.body.StartDate).getTime()).toBe(60 * 60 * 1000);
    expect(results).toMatchObject({ id: '7tfExisting', logType: 'USER_DEBUG', created: false });
  });

  it('creates a USER_DEBUG flag for another user even when DEVELOPER_LOG is requested', async () => {
    mockQueryRecords([]);
    mockedGenericRequest.mockResolvedValueOnce({ id: '7tfNew' });

    const results = await upsertTraceFlag(org, {
      tracedEntityId: OTHER_USER_ID,
      logType: 'DEVELOPER_LOG',
      debugLevelId: '7dl1',
      durationMinutes: 5000,
    });

    const [, payload] = mockedGenericRequest.mock.calls[0];
    expect(payload.method).toBe('POST');
    expect(payload.url).toBe('/tooling/sobjects/TraceFlag');
    expect(payload.body.TracedEntityId).toBe(OTHER_USER_ID);
    expect(payload.body.LogType).toBe('USER_DEBUG');
    expect(new Date(payload.body.ExpirationDate).getTime() - new Date(payload.body.StartDate).getTime()).toBe(24 * 60 * 60 * 1000);
    expect(results).toMatchObject({ id: '7tfNew', logType: 'USER_DEBUG', created: true });
  });

  it('skips the lookup when the existing trace flag id is provided', async () => {
    mockedGenericRequest.mockResolvedValueOnce(undefined);

    await upsertTraceFlag(org, {
      tracedEntityId: CURRENT_USER_ID,
      debugLevelId: '7dl1',
      durationMinutes: 30,
      existingTraceFlagId: '7tfKnown',
    });

    expect(mockedQuery).not.toHaveBeenCalled();
    expect(mockedGenericRequest.mock.calls[0][1].url).toBe('/tooling/sobjects/TraceFlag/7tfKnown');
  });
});

describe('createDebugLevel', () => {
  beforeEach(() => {
    mockedGenericRequest.mockReset();
  });

  it('keeps the legacy defaults when called without options', async () => {
    mockedGenericRequest.mockResolvedValueOnce({ id: '7dlNew' }).mockResolvedValueOnce({ Id: '7dlNew' });

    await createDebugLevel(org);

    const [, payload] = mockedGenericRequest.mock.calls[0];
    expect(payload.body).toEqual({
      DeveloperName: 'USER_DEBUG_FINEST',
      Language: 'en_US',
      MasterLabel: 'FINEST',
      ApexCode: 'FINEST',
      ApexProfiling: 'FINEST',
      Callout: 'FINEST',
      Database: 'FINEST',
      Nba: 'FINEST',
      System: 'FINEST',
      Validation: 'FINEST',
      Visualforce: 'FINEST',
      Wave: 'FINEST',
      Workflow: 'FINEST',
    });
  });

  it('applies a custom name and levels', async () => {
    mockedGenericRequest.mockResolvedValueOnce({ id: '7dlNew' }).mockResolvedValueOnce({ Id: '7dlNew' });

    await createDebugLevel(org, {
      developerName: 'Jetstream_Analyzer',
      masterLabel: 'Jetstream Analyzer',
      levels: { Wave: 'NONE', DataAccess: 'NONE' },
    });

    const [, payload] = mockedGenericRequest.mock.calls[0];
    expect(payload.body).toMatchObject({
      DeveloperName: 'Jetstream_Analyzer',
      MasterLabel: 'Jetstream Analyzer',
      ApexCode: 'FINEST',
      Wave: 'NONE',
      DataAccess: 'NONE',
    });
  });
});
