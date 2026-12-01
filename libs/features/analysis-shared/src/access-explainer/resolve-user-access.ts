import type { AccessGrant, AccessSource, AccessVerdict, UserAccessSnapshot } from './access-explainer.types';

/** Answers "does this source carry the permission being asked about?" */
export type SourceGrantsPermission = (sourceId: string) => boolean;

/**
 * Resolves one permission for a user.
 *
 * - Direct sources (profile, assigned permission sets) always count.
 * - A group member counts unless a muting set in the SAME group also carries the permission.
 * - The user has access when at least one grant is effective and does not need session activation. A
 *   permission muted in one group is still granted if a profile, another permission set or another group
 *   supplies it. Session-based grants are listed but do not count, since they only apply once activated.
 */
export function resolveUserPermission(
  snapshot: UserAccessSnapshot,
  permission: string,
  grantsPermission: SourceGrantsPermission,
): AccessVerdict {
  const grants: AccessGrant[] = [];

  for (const source of snapshot.directSources) {
    if (grantsPermission(source.id)) {
      grants.push({ source, mutedBy: [], effective: true, ...sessionActivationFlag(source.requiresSessionActivation) });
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
          ...sessionActivationFlag(group.requiresSessionActivation || source.requiresSessionActivation),
        });
      }
    }
  }

  return { permission, allowed: isAnyGrantActive(grants), grants };
}

function sessionActivationFlag(requiresSessionActivation?: boolean): Pick<AccessGrant, 'requiresSessionActivation'> {
  return requiresSessionActivation ? { requiresSessionActivation: true } : {};
}

/** A grant gives access in a normal login when it is not muted and does not wait on session activation */
export function isGrantActive({ effective, requiresSessionActivation }: AccessGrant): boolean {
  return effective && !requiresSessionActivation;
}

function isAnyGrantActive(grants: AccessGrant[]): boolean {
  return grants.some(isGrantActive);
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

/**
 * Adds the overriding grants (e.g. Modify All Data) to a verdict, even when it is already allowed, so every
 * path to the permission is listed
 */
export function applyOverride(verdict: AccessVerdict, override: AccessVerdict, overrideLabel: string): AccessVerdict {
  const overrideGrants = override.grants.map((grant) => ({ ...grant, overriddenBy: overrideLabel }));
  if (overrideGrants.length === 0) {
    return verdict;
  }
  const grants = [...verdict.grants, ...overrideGrants];
  return { ...verdict, grants, allowed: isAnyGrantActive(grants) };
}
