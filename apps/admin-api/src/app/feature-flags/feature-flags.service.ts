import {
  AdminSessionUser,
  FeatureFlagEntityStatus,
  FeatureFlagOverrides,
  FeatureFlagSummary,
  UpdateFeatureFlagOverridesRequest,
  UpdateFeatureFlagOverridesResult,
} from '@jetstream/admin/types';
import { prisma } from '@jetstream/api-config';
import { AuditLogAction, AuditLogResource, createAuditLog } from '@jetstream/audit-logs';
import {
  FEATURE_FLAGS,
  FeatureFlagKey,
  isFeatureFlagKey,
  resolveFeatureFlagValue,
  TEAM_MEMBER_STATUS_ACTIVE,
  TEAM_STATUS_ACTIVE,
} from '@jetstream/types';
import { or } from '@prisma/orm-postgres/orm-client';
import { NotFoundError, RequestMetadata } from '../utils/route.utils';

/** Overrides are few and hand-managed, so the per-flag lists are capped rather than paginated */
const OVERRIDE_LIST_LIMIT = 1000;

const FLAG_KEYS = Object.keys(FEATURE_FLAGS) as FeatureFlagKey[];

function assertFeatureFlagKey(key: string): asserts key is FeatureFlagKey {
  if (!isFeatureFlagKey(key)) {
    throw new NotFoundError(`Feature flag ${key} not found`);
  }
}

/** Same rule the app uses when resolving flags: an ACTIVE membership in an ACTIVE team */
function getActiveTeam(
  membership: { status: string; team: { id: string; name: string; status: string } | null } | null | undefined,
): { id: string; name: string } | null {
  if (membership?.status === TEAM_MEMBER_STATUS_ACTIVE && membership.team?.status === TEAM_STATUS_ACTIVE) {
    return membership.team;
  }
  return null;
}

export async function listFeatureFlags(): Promise<FeatureFlagSummary[]> {
  const [userCounts, teamCounts] = await Promise.all([
    prisma.orm.public.FeatureFlagOverride.where((override) => override.userId.isNotNull())
      .groupBy('key')
      .aggregate((aggregate) => ({ total: aggregate.count() })),
    prisma.orm.public.FeatureFlagOverride.where((override) => override.teamId.isNotNull())
      .groupBy('key')
      .aggregate((aggregate) => ({ total: aggregate.count() })),
  ]);
  const userCountByKey = new Map<string, number>(userCounts.map(({ key, total }) => [key, total]));
  const teamCountByKey = new Map<string, number>(teamCounts.map(({ key, total }) => [key, total]));

  return FLAG_KEYS.map((key) => ({
    key,
    description: FEATURE_FLAGS[key].description,
    defaultValue: FEATURE_FLAGS[key].defaultValue,
    userOverrideCount: userCountByKey.get(key) ?? 0,
    teamOverrideCount: teamCountByKey.get(key) ?? 0,
  }));
}

export async function getFeatureFlagOverrides(key: string): Promise<FeatureFlagOverrides> {
  assertFeatureFlagKey(key);

  const [userOverrides, teamOverrides] = await Promise.all([
    prisma.orm.public.FeatureFlagOverride.where({ key })
      .where((override) => override.userId.isNotNull())
      .orderBy((override) => override.updatedAt.desc())
      .limit(OVERRIDE_LIST_LIMIT)
      .select('enabled', 'updatedAt')
      .include('user', (user) =>
        user
          .select('id', 'email', 'name')
          .include('teamMembership', (membership) =>
            membership.select('status').include('team', (team) => team.select('id', 'name', 'status')),
          ),
      )
      .all(),
    prisma.orm.public.FeatureFlagOverride.where({ key })
      .where((override) => override.teamId.isNotNull())
      .orderBy((override) => override.updatedAt.desc())
      .limit(OVERRIDE_LIST_LIMIT)
      .select('enabled', 'updatedAt')
      .include('team', (team) => team.select('id', 'name'))
      .all(),
  ]);

  const teamOverrideByTeamId = new Map<string, boolean>();
  for (const { team, enabled } of teamOverrides) {
    if (team) {
      teamOverrideByTeamId.set(team.id, enabled);
    }
  }

  return {
    flag: { key, description: FEATURE_FLAGS[key].description, defaultValue: FEATURE_FLAGS[key].defaultValue },
    users: userOverrides.flatMap(({ user, enabled, updatedAt }) => {
      if (!user) {
        return [];
      }
      const activeTeam = getActiveTeam(user.teamMembership);
      return {
        userId: user.id,
        email: user.email,
        name: user.name,
        enabled,
        updatedAt: updatedAt.toISOString(),
        teamId: activeTeam?.id ?? null,
        teamName: activeTeam?.name ?? null,
        teamOverride: activeTeam ? (teamOverrideByTeamId.get(activeTeam.id) ?? null) : null,
      };
    }),
    teams: teamOverrides.flatMap(({ team, enabled, updatedAt }) =>
      team ? { teamId: team.id, name: team.name, enabled, updatedAt: updatedAt.toISOString() } : [],
    ),
  };
}

function buildStatuses({
  userOverrides = new Map<string, boolean>(),
  teamOverrides = new Map<string, boolean>(),
}: {
  userOverrides?: Map<string, boolean>;
  teamOverrides?: Map<string, boolean>;
}): FeatureFlagEntityStatus[] {
  return FLAG_KEYS.map((key) => {
    const override = userOverrides.get(key) ?? null;
    const teamOverride = teamOverrides.get(key) ?? null;
    return {
      key,
      description: FEATURE_FLAGS[key].description,
      defaultValue: FEATURE_FLAGS[key].defaultValue,
      override,
      teamOverride,
      effective: resolveFeatureFlagValue(key, [override, teamOverride]),
    };
  });
}

/** Every flag as it applies to one user, including what their active team contributes */
export async function getUserFeatureFlagStatuses(userId: string): Promise<FeatureFlagEntityStatus[]> {
  const membership = await prisma.orm.public.TeamMember.where({ userId })
    .select('status')
    .include('team', (team) => team.select('id', 'name', 'status'))
    .first();
  const activeTeam = getActiveTeam(membership);

  const overrides = await prisma.orm.public.FeatureFlagOverride.where((override) =>
    or(override.userId.eq(userId), ...(activeTeam ? [override.teamId.eq(activeTeam.id)] : [])),
  )
    .select('key', 'enabled', 'userId')
    .all();
  const userOverrides = new Map<string, boolean>();
  const teamOverrides = new Map<string, boolean>();
  for (const { key, enabled, userId: overrideUserId } of overrides) {
    (overrideUserId ? userOverrides : teamOverrides).set(key, enabled);
  }

  return buildStatuses({ userOverrides, teamOverrides });
}

/**
 * Every flag as it applies to a team's members who have no override of their own. The team's override
 * is the primary value here, so it is reported as `override` rather than `teamOverride`.
 */
export async function getTeamFeatureFlagStatuses(teamId: string): Promise<FeatureFlagEntityStatus[]> {
  const overrides = await prisma.orm.public.FeatureFlagOverride.where({ teamId }).select('key', 'enabled').all();
  return buildStatuses({ userOverrides: new Map<string, boolean>(overrides.map(({ key, enabled }) => [key, enabled])) });
}

export async function updateFeatureFlagOverrides(
  key: string,
  { scope, ids, action }: UpdateFeatureFlagOverridesRequest,
  admin: AdminSessionUser,
  requestMetadata: RequestMetadata,
): Promise<UpdateFeatureFlagOverridesResult> {
  assertFeatureFlagKey(key);
  const targetIds = Array.from(new Set(ids));
  const targetColumn = scope === 'user' ? 'userId' : 'teamId';

  // Fail with a 404 instead of a foreign key error when any selected row has since been deleted
  const { total: existingCount } =
    scope === 'user'
      ? await prisma.orm.public.User.where((user) => user.id.in(targetIds)).aggregate((aggregate) => ({ total: aggregate.count() }))
      : await prisma.orm.public.Team.where((team) => team.id.in(targetIds)).aggregate((aggregate) => ({ total: aggregate.count() }));
  if (existingCount !== targetIds.length) {
    throw new NotFoundError(`${targetIds.length - existingCount} of the selected ${scope === 'user' ? 'users' : 'teams'} no longer exist`);
  }

  const affected = await prisma.transaction(async (tx) => {
    const targetedOverrides = tx.orm.public.FeatureFlagOverride.where({ key }).where((override) => override[targetColumn].in(targetIds));
    if (action === 'remove') {
      return await targetedOverrides.deleteAndCount();
    }
    const created = await tx.orm.public.FeatureFlagOverride.createAll(
      targetIds.map((id) => (scope === 'user' ? { key, userId: id, enabled: true } : { key, teamId: id, enabled: true })),
      { onConflict: 'skip' },
    );
    // Rows saved as disabled are left over from before the admin app; turn them on instead of skipping them
    const reenabled = await targetedOverrides.where({ enabled: false }).updateAndCount({ enabled: true });
    return created.length + reenabled;
  });

  await createAuditLog({
    action: action === 'enable' ? AuditLogAction.ADMIN_FEATURE_FLAG_OVERRIDES_ENABLED : AuditLogAction.ADMIN_FEATURE_FLAG_OVERRIDES_REMOVED,
    resource: AuditLogResource.FEATURE_FLAG,
    resourceId: key,
    metadata: { adminEmail: admin.email, scope, ids: targetIds, affected },
    ...requestMetadata,
  });

  return { affected };
}
