import type { AccessGrant, AccessSource, AccessVerdict, UserAccessSnapshot } from './access-explainer.types';

/** Answers "does this source carry the permission being asked about?" */
export type SourceGrantsPermission = (sourceId: string) => boolean;

/**
 * Resolves one permission for a user.
 *
 * - Direct sources (profile, assigned permission sets) always count.
 * - A group member counts unless a muting set in the SAME group also carries the permission.
 * - The user has access when at least one grant is effective. A permission muted in one group is still
 *   granted if a profile, another permission set or another group supplies it.
 */
export function resolveUserPermission(
  snapshot: UserAccessSnapshot,
  permission: string,
  grantsPermission: SourceGrantsPermission,
): AccessVerdict {
  const grants: AccessGrant[] = [];

  for (const source of snapshot.directSources) {
    if (grantsPermission(source.id)) {
      grants.push({ source, mutedBy: [], effective: true });
    }
  }

  for (const group of snapshot.groups) {
    const mutedBy = group.mutingSets.filter(({ id }) => grantsPermission(id));
    for (const source of group.members) {
      if (grantsPermission(source.id)) {
        grants.push({
          source,
          viaGroup: { id: group.id, label: group.label },
          mutedBy,
          effective: mutedBy.length === 0,
        });
      }
    }
  }

  return { permission, allowed: grants.some(({ effective }) => effective), grants };
}

/** Every source id that could carry a permission for this user: used to scope the permission queries. */
export function getAllSourceIds(snapshot: UserAccessSnapshot): string[] {
  const ids = new Set<string>();
  const add = (sources: AccessSource[]) => sources.forEach(({ id }) => ids.add(id));
  add(snapshot.directSources);
  for (const { members, mutingSets } of snapshot.groups) {
    add(members);
    add(mutingSets);
  }
  return [...ids];
}

/** Adds the overriding grant (e.g. Modify All Data) onto a verdict that is not already allowed by itself */
export function applyOverride(verdict: AccessVerdict, override: AccessVerdict, overrideLabel: string): AccessVerdict {
  const overrideGrants = override.grants.map((grant) => ({ ...grant, overriddenBy: overrideLabel }));
  if (overrideGrants.length === 0) {
    return verdict;
  }
  const grants = [...verdict.grants, ...overrideGrants];
  return { ...verdict, grants, allowed: grants.some(({ effective }) => effective) };
}
