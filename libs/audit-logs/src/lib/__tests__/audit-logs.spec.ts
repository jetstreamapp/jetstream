import { prisma } from '@jetstream/api-config';
import { createDbMock, DbMock } from '@jetstream/prisma/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AUDIT_LOG_EXPORT_MAX_RECORDS, getTeamAuditLogs, getTeamAuditLogsForExport } from '../audit-logs';

vi.mock('@jetstream/api-config', async () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  prisma: (await vi.importActual<typeof import('@jetstream/prisma/testing')>('@jetstream/prisma/testing')).createDbMock(),
}));

const db = prisma as unknown as DbMock;

describe('getTeamAuditLogsForExport', () => {
  const range = { teamId: 'team-1', startDate: new Date('2026-01-01T00:00:00Z'), endDate: new Date('2026-02-01T00:00:00Z') };

  beforeEach(() => {
    Object.assign(db, createDbMock());
    const { AuditLog } = db.orm.public;
    let limit: number | undefined;
    AuditLog.limit.mockImplementation((value: number) => {
      limit = value;
      return AuditLog;
    });
    AuditLog.all.mockImplementation(async () => storedRecords.slice(0, limit));
  });

  let storedRecords: { id: number }[] = [];

  it.each([
    { storedCount: AUDIT_LOG_EXPORT_MAX_RECORDS, truncated: false },
    { storedCount: AUDIT_LOG_EXPORT_MAX_RECORDS + 1, truncated: true },
  ])('reports truncated=$truncated for $storedCount matching records', async ({ storedCount, truncated }) => {
    storedRecords = Array.from({ length: storedCount }, (_, id) => ({ id }));

    const result = await getTeamAuditLogsForExport(range);

    expect(result.truncated).toBe(truncated);
    expect(result.records).toHaveLength(AUDIT_LOG_EXPORT_MAX_RECORDS);
  });
});

describe('getTeamAuditLogs', () => {
  beforeEach(() => {
    Object.assign(db, createDbMock());
    const { AuditLog } = db.orm.public;
    AuditLog.all.mockResolvedValue([]);
  });

  it('starts after the cursor row without reading its timestamp into JavaScript', async () => {
    const { AuditLog } = db.orm.public;
    AuditLog.first.mockResolvedValue({ id: 'entry-1' });

    await getTeamAuditLogs({ teamId: 'team-1', cursor: { id: 'entry-1' } });

    // A Date would drop the microseconds and skip entries written within the same millisecond
    expect(AuditLog.select).toHaveBeenCalledWith('id');
    expect(AuditLog.cursor).not.toHaveBeenCalled();
  });

  it('returns an empty page for a cursor that is not one of the team entries', async () => {
    const { AuditLog } = db.orm.public;
    AuditLog.first.mockResolvedValue(null);

    await expect(getTeamAuditLogs({ teamId: 'team-1', cursor: { id: 'entry-1' } })).resolves.toEqual({
      records: [],
      hasMore: false,
      nextCursor: null,
    });
    expect(AuditLog.all).not.toHaveBeenCalled();
  });
});
