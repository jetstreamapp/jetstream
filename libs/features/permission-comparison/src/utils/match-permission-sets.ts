import { getManagedPermissionSetSource, isManagedPermissionSet } from '@jetstream/shared/ui-utils';
import type { Maybe, PermissionSetRecord } from '@jetstream/types';
import type {
  AmbiguousPermissionSet,
  PermissionComparisonParentType,
  PermissionSetMatch,
  PermissionSetMatchResult,
  UnmatchedPermissionSet,
} from './permission-comparison-types';
import { getPermissionSetIdentity } from './permission-set-identity';

export const STANDARD_PROFILE_SYSTEM_PERMISSIONS_REASON =
  'Salesforce does not allow the system permissions of a standard profile to be changed';

function sortByTypeThenLabel<T extends { type: PermissionComparisonParentType; label: string }>(items: T[]): T[] {
  return items.sort((a, b) => (a.type === b.type ? a.label.localeCompare(b.label) : a.type === 'Profile' ? -1 : 1));
}

function groupByKey(records: PermissionSetRecord[]): Map<string, UnmatchedPermissionSet[]> {
  const output = new Map<string, UnmatchedPermissionSet[]>();
  records.forEach((record) => {
    const identity = getPermissionSetIdentity(record);
    if (!identity) {
      return;
    }
    const keyed = { ...identity, record };
    const existing = output.get(identity.key);
    if (existing) {
      existing.push(keyed);
    } else {
      output.set(identity.key, [keyed]);
    }
  });
  return output;
}

function getMatch(
  source: UnmatchedPermissionSet,
  target: UnmatchedPermissionSet,
  targetOrgNamespacePrefix: Maybe<string>,
): PermissionSetMatch {
  return {
    key: source.key,
    type: source.type,
    label: source.label,
    name: source.name,
    source: source.record,
    target: target.record,
    targetReadOnlyReason:
      source.type === 'PermissionSet' && isManagedPermissionSet(target.record, targetOrgNamespacePrefix)
        ? `Provided by ${getManagedPermissionSetSource(target.record)}, Salesforce does not allow it to be changed`
        : null,
    targetSystemPermissionsReadOnlyReason:
      source.type === 'Profile' && !target.record.IsCustom ? STANDARD_PROFILE_SYSTEM_PERMISSIONS_REASON : null,
  };
}

/**
 * Pairs the profiles and permission sets of two orgs and reports the ones that only exist on one side, or whose name is
 * not enough to tell which one to pair.
 */
export function matchPermissionSets(
  sourceRecords: PermissionSetRecord[],
  targetRecords: PermissionSetRecord[],
  targetOrgNamespacePrefix: Maybe<string>,
): PermissionSetMatchResult {
  const sourceByKey = groupByKey(sourceRecords);
  const targetByKey = groupByKey(targetRecords);

  const matched: PermissionSetMatch[] = [];
  const sourceOnly: UnmatchedPermissionSet[] = [];
  const targetOnly: UnmatchedPermissionSet[] = [];
  const ambiguous: AmbiguousPermissionSet[] = [];

  new Set([...sourceByKey.keys(), ...targetByKey.keys()]).forEach((key) => {
    const sources = sourceByKey.get(key) || [];
    const targets = targetByKey.get(key) || [];
    if (sources.length > 1 || targets.length > 1) {
      const { type, label } = sources[0] || targets[0];
      ambiguous.push({ key, type, label, sourceCount: sources.length, targetCount: targets.length });
    } else if (!targets.length) {
      sourceOnly.push(sources[0]);
    } else if (!sources.length) {
      targetOnly.push(targets[0]);
    } else {
      matched.push(getMatch(sources[0], targets[0], targetOrgNamespacePrefix));
    }
  });

  return {
    matched: sortByTypeThenLabel(matched),
    sourceOnly: sortByTypeThenLabel(sourceOnly),
    targetOnly: sortByTypeThenLabel(targetOnly),
    ambiguous: sortByTypeThenLabel(ambiguous),
  };
}
