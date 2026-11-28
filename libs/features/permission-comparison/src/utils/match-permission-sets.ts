import { getManagedPermissionSetSource, isManagedPermissionSet, isPermissionSetWithProfile } from '@jetstream/shared/ui-utils';
import type { Maybe, PermissionSetRecord } from '@jetstream/types';
import type {
  PermissionComparisonParentType,
  PermissionSetMatch,
  PermissionSetMatchResult,
  UnmatchedPermissionSet,
} from './permission-comparison-types';

interface KeyedPermissionSet {
  key: string;
  type: PermissionComparisonParentType;
  label: string;
  name: string;
  record: PermissionSetRecord;
}

/**
 * Ids are never the same in two orgs, so profiles are paired on the profile name and permission sets on their
 * namespace + api name. The type prefix keeps a profile and a permission set that share a name apart.
 */
function getKeyedPermissionSet(record: PermissionSetRecord): KeyedPermissionSet | null {
  if (isPermissionSetWithProfile(record)) {
    // Profile filtering hides the name of profiles the user cannot view, which leaves nothing to match on
    if (!record.Profile?.Name) {
      return null;
    }
    const profileName = record.Profile.Name;
    return { key: `Profile:${profileName.toLowerCase()}`, type: 'Profile', label: profileName, name: profileName, record };
  }
  const namespace = record.NamespacePrefix || '';
  return {
    key: `PermissionSet:${namespace.toLowerCase()}:${record.Name.toLowerCase()}`,
    type: 'PermissionSet',
    label: record.Label,
    name: namespace ? `${namespace}__${record.Name}` : record.Name,
    record,
  };
}

function toUnmatched({ key, type, label, name, record }: KeyedPermissionSet): UnmatchedPermissionSet {
  return { key, type, label, name, record };
}

function sortByTypeThenLabel<T extends { type: PermissionComparisonParentType; label: string }>(items: T[]): T[] {
  return items.sort((a, b) => (a.type === b.type ? a.label.localeCompare(b.label) : a.type === 'Profile' ? -1 : 1));
}

/**
 * Pairs the profiles and permission sets of two orgs and reports the ones that only exist on one side.
 */
export function matchPermissionSets(
  sourceRecords: PermissionSetRecord[],
  targetRecords: PermissionSetRecord[],
  targetOrgNamespacePrefix: Maybe<string>,
): PermissionSetMatchResult {
  const targetByKey = new Map<string, KeyedPermissionSet>();
  targetRecords.forEach((record) => {
    const keyed = getKeyedPermissionSet(record);
    if (keyed) {
      targetByKey.set(keyed.key, keyed);
    }
  });

  const matched: PermissionSetMatch[] = [];
  const sourceOnly: UnmatchedPermissionSet[] = [];
  const matchedKeys = new Set<string>();

  sourceRecords.forEach((record) => {
    const source = getKeyedPermissionSet(record);
    if (!source || matchedKeys.has(source.key)) {
      return;
    }
    const target = targetByKey.get(source.key);
    if (!target) {
      sourceOnly.push(toUnmatched(source));
      return;
    }
    matchedKeys.add(source.key);
    matched.push({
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
    });
  });

  const targetOnly = Array.from(targetByKey.values())
    .filter(({ key }) => !matchedKeys.has(key))
    .map(toUnmatched);

  return {
    matched: sortByTypeThenLabel(matched),
    sourceOnly: sortByTypeThenLabel(sourceOnly),
    targetOnly: sortByTypeThenLabel(targetOnly),
  };
}
