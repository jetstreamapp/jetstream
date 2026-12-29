import type { DescribeMap, MatchKey, ObjectActionStatus, ObjectSettings, OrgLineage } from '@jetstream/data-migration-engine';
import { ALLOW_PRODUCTION_TARGETS } from '@jetstream/data-migration-engine';
import type { SalesforceOrgUi } from '@jetstream/types';

export function describeMatchKey(matchKey: MatchKey): string {
  switch (matchKey.kind) {
    case 'fields':
      return matchKey.fields.join(' + ');
    case 'sameId':
      return 'the same record Id';
    default:
      return 'previously migrated records';
  }
}

export const describeMatchKeys = (matchKeys: MatchKey[]) => matchKeys.map(describeMatchKey).join(', then ');

/** Finds what another match key cannot, such as records without a value in the field, so a second run does not insert them again */
export function addHistoryKey(matchKeys: MatchKey[]): MatchKey[] {
  return matchKeys.some(({ kind }) => kind === 'previousRun') ? matchKeys : [...matchKeys, { kind: 'previousRun' }];
}

export function describeNotUnique(fields: string[]) {
  return `${fields.join(' + ')} ${fields.length === 1 ? 'is' : 'are'} not unique in the target org, so another record with the same value could be updated. Check the matches in the Review step.`;
}

/**
 * Masked unless the user decides otherwise: automation in a sandbox must not reach real customers. An org that does not
 * say what it is counts as production. Any target that can be written to is a sandbox while production is not allowed.
 */
export function isMaskedByDefault(sourceOrg: SalesforceOrgUi | null, targetOrg: SalesforceOrgUi | null, lineage: OrgLineage | null) {
  if (!sourceOrg || !targetOrg) {
    return false;
  }
  const isProductionSource = (lineage?.sourceIsSandbox ?? sourceOrg.orgIsSandbox) !== true;
  const isSandboxTarget = !ALLOW_PRODUCTION_TARGETS || (lineage?.targetIsSandbox ?? targetOrg.orgIsSandbox) !== false;
  return isProductionSource && isSandboxTarget;
}

/** The first object whose records cannot be recognized yet, as a reason not to go on */
export function getActionProblem({
  sobjects,
  statuses,
  objects,
  hasAction,
  failedObjects,
  isLoading,
  getObjectLabel,
}: {
  sobjects: string[];
  statuses: Record<string, ObjectActionStatus>;
  objects: Record<string, Partial<ObjectSettings>>;
  hasAction: boolean;
  failedObjects: string[];
  isLoading: (sobject: string) => boolean;
  getObjectLabel: (sobject: string) => string;
}): string | null {
  if (!hasAction && sobjects.some((sobject) => !objects[sobject]?.writeMode)) {
    return 'Choose what should happen in the target';
  }
  for (const sobject of sobjects) {
    const status = statuses[sobject];
    if (isLoading(sobject) && objects[sobject]?.writeMode && objects[sobject].writeMode !== 'create') {
      return 'Loading fields…';
    }
    if (status === 'noKey' && failedObjects.includes(sobject)) {
      return `The fields of ${getObjectLabel(sobject)} could not be read`;
    }
    if (status === 'noKey') {
      return `Choose how ${getObjectLabel(sobject)} records are matched`;
    }
    if (status === 'maskedKey') {
      return `${getObjectLabel(sobject)} is matched on a masked field. Choose another field, or turn off masking for it.`;
    }
  }
  return null;
}

/** The fields of both orgs are needed before it can be said whether one of them is unique */
export function isDescribePending(sobject: string, orgs: { describes: DescribeMap; failed: string[] }[]) {
  return orgs.some(({ describes, failed }) => !describes[sobject] && !failed.includes(sobject));
}
