import { getQualifiedApiName } from '@jetstream/feature/manage-permissions';
import { queryAll } from '@jetstream/shared/data';
import { formatNumber, isPermissionSetWithProfile } from '@jetstream/shared/ui-utils';
import { splitArrayToMaxSize } from '@jetstream/shared/utils';
import type { PermissionSetRecord, SalesforceOrgUi } from '@jetstream/types';
import { composeQuery, getField } from '@jetstreamapp/soql-parser-js';
import type { PermissionComparisonParentType } from './permission-comparison-types';

const MAX_IDS_IN_QUERY = 200;
const MAX_NAMED_LABELS = 3;

export interface PermissionSetIdentity {
  /** Stable across orgs, the type prefix keeps a profile and a permission set that share a name apart */
  key: string;
  type: PermissionComparisonParentType;
  label: string;
  name: string;
}

/**
 * Ids are never the same in two orgs, so profiles are identified by the profile name and permission sets by their
 * namespace + api name.
 */
export function getPermissionSetIdentity(record: PermissionSetRecord): PermissionSetIdentity | null {
  if (isPermissionSetWithProfile(record)) {
    // Profile filtering hides the name of profiles the user cannot view, which leaves nothing to match on
    if (!record.Profile?.Name) {
      return null;
    }
    const profileName = record.Profile.Name;
    return { key: `Profile:${profileName.toLowerCase()}`, type: 'Profile', label: profileName, name: profileName };
  }
  return {
    key: `PermissionSet:${(record.NamespacePrefix || '').toLowerCase()}:${record.Name.toLowerCase()}`,
    type: 'PermissionSet',
    label: record.Label,
    name: getQualifiedApiName(record.Name, record.NamespacePrefix),
  };
}

export interface ExpectedPermissionSet {
  id: string;
  key: string;
  label: string;
}

/**
 * Throws unless every id still belongs to the profile or permission set it was matched on. The lists can come from a
 * cache, so a renamed or deleted one would otherwise be compared, or changed, under its old name.
 */
export async function assertPermissionSetsUnchanged(org: SalesforceOrgUi, expected: ExpectedPermissionSet[]): Promise<void> {
  const currentKeyById = new Map<string, string | null>();
  for (const chunk of splitArrayToMaxSize(expected, MAX_IDS_IN_QUERY)) {
    const { queryResults } = await queryAll<PermissionSetRecord>(
      org,
      composeQuery({
        fields: [
          getField('Id'),
          getField('Name'),
          getField('Label'),
          getField('NamespacePrefix'),
          getField('IsOwnedByProfile'),
          getField('Profile.Name'),
        ],
        sObject: 'PermissionSet',
        where: { left: { field: 'Id', operator: 'IN', value: chunk.map(({ id }) => id), literalType: 'STRING' } },
      }),
    );
    queryResults.records.forEach((record) => currentKeyById.set(record.Id, getPermissionSetIdentity(record)?.key ?? null));
  }

  const changed = expected.filter(({ id, key }) => currentKeyById.get(id) !== key);
  if (changed.length) {
    const named = changed.slice(0, MAX_NAMED_LABELS).map(({ label }) => label);
    const remainder = changed.length - named.length;
    throw new Error(
      `These no longer exist in ${org.label} under the name they were matched on: ${named.join(', ')}` +
        `${remainder > 0 ? ` and ${formatNumber(remainder)} more` : ''}. Go back, refresh the lists and compare again.`,
    );
  }
}
