import { ALL_FEATURE_FLAG_KEYS } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbMock = await vi.hoisted(async () =>
  (await vi.importActual<typeof import('@jetstream/prisma/testing')>('@jetstream/prisma/testing')).createDbMock(),
);
const createAuditLogMock = vi.hoisted(() => vi.fn());

vi.mock('@jetstream/api-config', () => ({ prisma: dbMock }));
vi.mock('@prisma/orm-postgres/orm-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@prisma/orm-postgres/orm-client')>()),
  or: (...conditions: unknown[]) => ({ or: conditions }),
}));
vi.mock('@jetstream/audit-logs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/audit-logs')>()),
  createAuditLog: createAuditLogMock,
}));

const FLAG = ALL_FEATURE_FLAG_KEYS[0];
const ADMIN = { email: 'admin@example.com', name: null, picture: null };
const REQUEST_METADATA = { ipAddress: '127.0.0.1', userAgent: 'test' };
const USER_ID = '11111111-1111-4111-8111-111111111111';
const TEAM_ID = '22222222-2222-4222-8222-222222222222';

const { FeatureFlagOverride, TeamMember, User, Team } = dbMock.orm.public;

/** Runs a `where` callback against a recording model, e.g. `id.in(ids)` becomes `{ id: { in: ids } }` */
function describeFilter(filter: (model: unknown) => unknown) {
  const model = new Proxy(
    {},
    {
      get: (_target, field: string) =>
        new Proxy({}, { get: (_operators, operator: string) => (value: unknown) => ({ [field]: { [operator]: value } }) }),
    },
  );
  return filter(model);
}

describe('feature flag admin service', () => {
  let service: typeof import('../feature-flags.service');

  beforeEach(async () => {
    vi.clearAllMocks();
    service = await import('../feature-flags.service');
  });

  describe('getUserFeatureFlagStatuses', () => {
    it('reports the team override separately and counts it toward the effective value', async () => {
      TeamMember.first.mockResolvedValue({ status: 'ACTIVE', team: { id: TEAM_ID, name: 'Acme', status: 'ACTIVE' } });
      FeatureFlagOverride.all.mockResolvedValue([{ key: FLAG, enabled: true, userId: null }]);

      const statuses = await service.getUserFeatureFlagStatuses(USER_ID);
      const status = statuses.find(({ key }) => key === FLAG);

      expect(statuses).toHaveLength(ALL_FEATURE_FLAG_KEYS.length);
      expect(status).toMatchObject({ override: null, teamOverride: true, effective: true });
    });

    it('ignores the team when the membership is not active', async () => {
      TeamMember.first.mockResolvedValue({ status: 'INACTIVE', team: { id: TEAM_ID, name: 'Acme', status: 'ACTIVE' } });
      FeatureFlagOverride.all.mockResolvedValue([]);

      await service.getUserFeatureFlagStatuses(USER_ID);

      expect(describeFilter(FeatureFlagOverride.where.mock.calls[0][0])).toEqual({ or: [{ userId: { eq: USER_ID } }] });
    });
  });

  describe('updateFeatureFlagOverrides', () => {
    it('rejects unknown flag keys', async () => {
      await expect(
        service.updateFeatureFlagOverrides('not-a-flag', { scope: 'user', ids: [USER_ID], action: 'enable' }, ADMIN, REQUEST_METADATA),
      ).rejects.toThrow('not found');
    });

    it('rejects ids that no longer exist', async () => {
      User.aggregate.mockResolvedValue({ total: 0 });
      await expect(
        service.updateFeatureFlagOverrides(FLAG, { scope: 'user', ids: [USER_ID], action: 'enable' }, ADMIN, REQUEST_METADATA),
      ).rejects.toThrow('no longer exist');
      expect(FeatureFlagOverride.createAll).not.toHaveBeenCalled();
    });

    it('creates new overrides, re-enables stale disabled rows and writes one audit log', async () => {
      User.aggregate.mockResolvedValue({ total: 1 });
      FeatureFlagOverride.createAll.mockResolvedValue([{ key: FLAG }]);
      FeatureFlagOverride.updateAndCount.mockResolvedValue(2);

      const result = await service.updateFeatureFlagOverrides(
        FLAG,
        { scope: 'user', ids: [USER_ID, USER_ID], action: 'enable' },
        ADMIN,
        REQUEST_METADATA,
      );

      expect(result).toEqual({ affected: 3 });
      expect(describeFilter(User.where.mock.calls[0][0])).toEqual({ id: { in: [USER_ID] } });
      expect(FeatureFlagOverride.createAll).toHaveBeenCalledWith([{ key: FLAG, userId: USER_ID, enabled: true }], { onConflict: 'skip' });
      // Only this flag's disabled rows for the selected users are turned back on
      expect(FeatureFlagOverride.where).toHaveBeenNthCalledWith(1, { key: FLAG });
      expect(describeFilter(FeatureFlagOverride.where.mock.calls[1][0])).toEqual({ userId: { in: [USER_ID] } });
      expect(FeatureFlagOverride.where).toHaveBeenNthCalledWith(3, { enabled: false });
      expect(FeatureFlagOverride.updateAndCount).toHaveBeenCalledWith({ enabled: true });
      expect(createAuditLogMock).toHaveBeenCalledTimes(1);
      expect(createAuditLogMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ADMIN_FEATURE_FLAG_OVERRIDES_ENABLED',
          resourceId: FLAG,
          metadata: expect.objectContaining({ scope: 'user', affected: 3 }),
        }),
      );
    });

    it('removes team overrides by team id', async () => {
      Team.aggregate.mockResolvedValue({ total: 1 });
      FeatureFlagOverride.deleteAndCount.mockResolvedValue(1);

      const result = await service.updateFeatureFlagOverrides(
        FLAG,
        { scope: 'team', ids: [TEAM_ID], action: 'remove' },
        ADMIN,
        REQUEST_METADATA,
      );

      expect(result).toEqual({ affected: 1 });
      expect(FeatureFlagOverride.where).toHaveBeenNthCalledWith(1, { key: FLAG });
      expect(describeFilter(FeatureFlagOverride.where.mock.calls[1][0])).toEqual({ teamId: { in: [TEAM_ID] } });
      expect(FeatureFlagOverride.deleteAndCount).toHaveBeenCalledTimes(1);
    });
  });

  describe('getFeatureFlagOverrides', () => {
    it("shows each user's team override for context", async () => {
      // User overrides are read first, then team overrides
      FeatureFlagOverride.all
        .mockResolvedValueOnce([
          {
            enabled: true,
            updatedAt: new Date(0),
            user: {
              id: USER_ID,
              email: 'a@example.com',
              name: 'A',
              teamMembership: { status: 'ACTIVE', team: { id: TEAM_ID, name: 'Acme', status: 'ACTIVE' } },
            },
          },
        ])
        .mockResolvedValueOnce([{ enabled: true, updatedAt: new Date(0), team: { id: TEAM_ID, name: 'Acme' } }]);

      const { flag, users, teams } = await service.getFeatureFlagOverrides(FLAG);

      expect(flag).toMatchObject({ key: FLAG });
      expect(users[0]).toMatchObject({ userId: USER_ID, teamId: TEAM_ID, teamOverride: true });
      expect(teams).toHaveLength(1);
    });
  });
});
