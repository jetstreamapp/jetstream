import { createPermissionSet, fetchPermissionSetLicenses } from '@jetstream/feature/manage-permissions';
import { logger } from '@jetstream/shared/client-logger';
import { queryAll } from '@jetstream/shared/data';
import { getErrorMessage, splitArrayToMaxSize } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { composeQuery, getField } from '@jetstreamapp/soql-parser-js';
import type { UnmatchedPermissionSet } from './permission-comparison-types';

const MAX_IDS_IN_QUERY = 200;

/** License ids of add-on licenses, the others are user licenses */
const PERMISSION_SET_LICENSE_ID_PREFIX = '0PL';

interface PermissionSetDetails {
  Id: string;
  Name: string;
  Label: string;
  NamespacePrefix: string | null;
  Description: string | null;
  HasActivationRequired: boolean;
  LicenseId: string | null;
  License: { Name: string } | null;
}

export interface CreateMissingPermissionSetResult {
  key: string;
  label: string;
  success: boolean;
  error?: string;
}

/**
 * Only the org's own permission sets can be created: a package has to be installed, profiles need a license and settings the
 * API does not offer, and a namespaced permission set would get a different API name in the target.
 */
export function canCreateInTarget({ type, record }: UnmatchedPermissionSet): boolean {
  return type === 'PermissionSet' && !record.NamespacePrefix && record.Type !== 'Standard' && record.Type !== 'Group';
}

/** License ids differ between orgs, so the same kind of license with the same name is what counts as the same license */
function getTargetLicense(
  sourceLicenseId: string,
  sourceLicenseName: string | undefined,
  targetLicenses: Awaited<ReturnType<typeof fetchPermissionSetLicenses>>,
) {
  const licenseType = sourceLicenseId.startsWith(PERMISSION_SET_LICENSE_ID_PREFIX) ? 'PermissionSetLicense' : 'UserLicense';
  const candidates = targetLicenses.filter(({ type, label }) => type === licenseType && label === sourceLicenseName);
  if (!candidates.length) {
    throw new Error(`The target org does not have the ${sourceLicenseName || 'required'} license.`);
  }
  if (candidates.length > 1) {
    throw new Error(`The target org has more than one license named ${sourceLicenseName}. Create this permission set in Salesforce.`);
  }
  return candidates[0];
}

/**
 * Creates empty permission sets in the target with the label, API name, description and license of the source. They then
 * exist in both orgs, so their permissions are reviewed and applied like any other difference.
 */
export async function createMissingPermissionSets(
  sourceOrg: SalesforceOrgUi,
  targetOrg: SalesforceOrgUi,
  items: UnmatchedPermissionSet[],
  onProgress?: (completed: number) => void,
): Promise<CreateMissingPermissionSetResult[]> {
  const detailsById = new Map<string, PermissionSetDetails>();
  for (const chunk of splitArrayToMaxSize(items, MAX_IDS_IN_QUERY)) {
    const { queryResults } = await queryAll<PermissionSetDetails>(
      sourceOrg,
      composeQuery({
        fields: [
          getField('Id'),
          getField('Name'),
          getField('Label'),
          getField('NamespacePrefix'),
          getField('Description'),
          getField('HasActivationRequired'),
          getField('LicenseId'),
          getField('License.Name'),
        ],
        sObject: 'PermissionSet',
        where: { left: { field: 'Id', operator: 'IN', value: chunk.map(({ record }) => record.Id), literalType: 'STRING' } },
      }),
    );
    queryResults.records.forEach((record) => detailsById.set(record.Id, record));
  }

  const needsLicense = Array.from(detailsById.values()).some(({ LicenseId }) => !!LicenseId);
  const targetLicenses = needsLicense ? await fetchPermissionSetLicenses(targetOrg) : [];

  const results: CreateMissingPermissionSetResult[] = [];
  for (const { key, label, record } of items) {
    try {
      const details = detailsById.get(record.Id);
      if (!details) {
        throw new Error('It no longer exists in the source org. Refresh the lists and try again.');
      }
      // The list can come from a cache. Created under its old name, it would still not have a match.
      if (details.Name !== record.Name || !!details.NamespacePrefix) {
        throw new Error('It was renamed in the source org. Refresh the lists and try again.');
      }
      const license = details.LicenseId ? getTargetLicense(details.LicenseId, details.License?.Name, targetLicenses) : null;
      await createPermissionSet(targetOrg, {
        label: details.Label,
        name: details.Name,
        description: details.Description || '',
        licenseId: license?.id || null,
        hasActivationRequired: details.HasActivationRequired,
      });
      results.push({ key, label, success: true });
    } catch (ex) {
      logger.warn('[PERMISSION COMPARISON] unable to create permission set', ex);
      results.push({ key, label, success: false, error: getErrorMessage(ex) });
    }
    onProgress?.(results.length);
  }
  return results;
}
