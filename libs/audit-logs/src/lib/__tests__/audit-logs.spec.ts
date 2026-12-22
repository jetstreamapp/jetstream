import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AUDIT_LOG_EXPORT_MAX_RECORDS, getTeamAuditLogsForExport } from '../audit-logs';

const findManyMock = vi.hoisted(() => vi.fn());

vi.mock('@jetstream/api-config', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  prisma: { auditLog: { findMany: findManyMock } },
}));

describe('getTeamAuditLogsForExport', () => {
  const range = { teamId: 'team-1', startDate: new Date('2026-01-01T00:00:00Z'), endDate: new Date('2026-02-01T00:00:00Z') };

  beforeEach(() => {
    findManyMock.mockReset();
    findManyMock.mockImplementation(async ({ take }: { take: number }) => storedRecords.slice(0, take));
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
