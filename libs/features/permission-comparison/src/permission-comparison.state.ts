import type { DescribeGlobalSObjectResult } from '@jetstream/types';
import { atomWithReset } from 'jotai/utils';
import type { PermissionSetMatch } from './utils/permission-comparison-types';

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
}

export const comparisonRequestState = atomWithReset<PermissionComparisonRequest | null>(null);
