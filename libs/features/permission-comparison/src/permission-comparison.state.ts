import type { DescribeGlobalSObjectResult } from '@jetstream/types';
import { atom } from 'jotai';
import { atomWithReset } from 'jotai/utils';
import {
  PERMISSION_DIFFERENCE_CATEGORIES,
  PermissionApplyReport,
  PermissionDifferenceCategory,
  PermissionSetMatch,
  PermissionSetMatchResult,
} from './utils/permission-comparison-types';

/**
 * Shared between the selection page and the results page. The source org is always the org selected in the header,
 * so only the target is stored here. Everything is reset when the source org changes.
 */
export const targetOrgIdState = atomWithReset<string | null>(null);
export const selectedProfileKeysState = atomWithReset<string[]>([]);
export const selectedPermissionSetKeysState = atomWithReset<string[]>([]);
/** Kept with the selection so managed permission sets that are selected are still listed after coming back from the results */
export const includeManagedPermissionSetsState = atomWithReset(false);
export const sobjectsState = atomWithReset<DescribeGlobalSObjectResult[] | null>(null);
export const selectedSObjectsState = atomWithReset<string[]>([]);

/**
 * Chosen objects split by whether the source org has them. After swapping the orgs or refreshing the list some can be
 * missing. They are kept instead of dropped, because without any object left everything would be compared.
 */
export const sobjectScopeState = atom((get) => {
  const sobjects = get(sobjectsState);
  const selectedSObjects = get(selectedSObjectsState);
  const sobjectNames = new Set((sobjects || []).map(({ name }) => name));
  const available = sobjects ? selectedSObjects.filter((name) => sobjectNames.has(name)) : selectedSObjects;
  const missing = sobjects ? selectedSObjects.filter((name) => !sobjectNames.has(name)) : [];
  return {
    available,
    missing,
    /** What was asked for cannot be compared, or it is not known yet whether it can be */
    isUnresolved: selectedSObjects.length > 0 && (!sobjects || available.length === 0),
  };
});
/** What to compare, in display order */
export const comparedCategoriesState = atomWithReset<PermissionDifferenceCategory[]>([...PERMISSION_DIFFERENCE_CATEGORIES]);
/** The source org the selections above were made for, which is how a header org switch made on another page is noticed */
export const selectionSourceOrgIdState = atomWithReset<string | null>(null);

/**
 * What the results page compares, captured when the user continues from the selection page. The org ids are part of
 * it because the matches hold record ids that only mean something in that exact pair of orgs.
 */
export interface PermissionComparisonRequest {
  sourceOrgId: string;
  targetOrgId: string;
  matches: PermissionSetMatch[];
  sobjects: string[];
  categories: PermissionDifferenceCategory[];
  /** What could not be paired up, included in the export */
  unmatched: Pick<PermissionSetMatchResult, 'sourceOnly' | 'targetOnly' | 'ambiguous'>;
}

export const comparisonRequestState = atomWithReset<PermissionComparisonRequest | null>(null);

/**
 * The last apply, kept outside of the results page so the results can still be downloaded after going back to the
 * selection. There is no undo, so losing the only record of what the target had before has to take more than a click.
 */
export interface LastPermissionApply {
  sourceOrgId: string;
  targetOrgId: string;
  report: PermissionApplyReport;
}

export const lastApplyState = atomWithReset<LastPermissionApply | null>(null);
