import { logger } from '@jetstream/shared/client-logger';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { useCallback, useEffect, useRef, useState } from 'react';
import { computePermissionDifferences } from './utils/compute-permission-differences';
import { loadPermissionSnapshot, PermissionComparisonCanceledError, PermissionSnapshotProgress } from './utils/load-permission-snapshot';
import type { PermissionDifferencesByCategory, PermissionSetMatch } from './utils/permission-comparison-types';

export interface PermissionComparisonState {
  loading: boolean;
  /** What each org is doing right now, shown while loading */
  sourceProgress: PermissionSnapshotProgress | null;
  targetProgress: PermissionSnapshotProgress | null;
  errorMessage: string | null;
  differences: PermissionDifferencesByCategory | null;
}

const INITIAL_STATE: PermissionComparisonState = {
  loading: true,
  sourceProgress: null,
  targetProgress: null,
  errorMessage: null,
  differences: null,
};

/**
 * Reads the permissions of the matched profiles and permission sets from both orgs and computes what differs.
 * `compare` re-reads both orgs, which is how the results are refreshed after differences are applied.
 */
export function usePermissionComparison(
  sourceOrg: SalesforceOrgUi,
  targetOrg: SalesforceOrgUi | null,
  matches: PermissionSetMatch[],
  sobjects: string[],
) {
  const [state, setState] = useState<PermissionComparisonState>(INITIAL_STATE);
  // Each run gets an id so a superseded or unmounted run can neither update state nor keep querying
  const activeRunId = useRef(0);

  // Org objects are replaced whenever the org list refreshes. Reading them through a ref keeps that from restarting
  // the comparison, which only depends on which two orgs are being compared.
  const latestOrgs = useRef({ sourceOrg, targetOrg });
  useEffect(() => {
    latestOrgs.current = { sourceOrg, targetOrg };
  });
  const sourceOrgId = sourceOrg.uniqueId;
  const targetOrgId = targetOrg?.uniqueId || null;

  const compare = useCallback(async () => {
    const { sourceOrg, targetOrg } = latestOrgs.current;
    if (!targetOrg || !matches.length) {
      return;
    }
    const runId = ++activeRunId.current;
    const isCanceled = () => activeRunId.current !== runId;
    setState((prevState) => ({ ...prevState, loading: true, errorMessage: null, sourceProgress: null, targetProgress: null }));

    try {
      const [source, target] = await Promise.all([
        loadPermissionSnapshot(
          sourceOrg,
          matches.map(({ source }) => source.Id),
          {
            sobjects,
            isCanceled,
            onProgress: (sourceProgress) => !isCanceled() && setState((prevState) => ({ ...prevState, sourceProgress })),
          },
        ),
        loadPermissionSnapshot(
          targetOrg,
          matches.map(({ target }) => target.Id),
          {
            sobjects,
            isCanceled,
            onProgress: (targetProgress) => !isCanceled() && setState((prevState) => ({ ...prevState, targetProgress })),
          },
        ),
      ]);
      if (isCanceled()) {
        return;
      }
      const differences = computePermissionDifferences(matches, source, target);
      setState({ loading: false, sourceProgress: null, targetProgress: null, errorMessage: null, differences });
    } catch (ex) {
      if (isCanceled() || ex instanceof PermissionComparisonCanceledError) {
        return;
      }
      // Superseding this run stops the other org's snapshot from continuing to page through queries behind the error
      activeRunId.current++;
      logger.warn('[PERMISSION COMPARISON] failed', ex);
      setState({ loading: false, sourceProgress: null, targetProgress: null, errorMessage: getErrorMessage(ex), differences: null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceOrgId, targetOrgId, matches, sobjects]);

  useEffect(() => {
    compare();
    return () => {
      activeRunId.current++;
    };
  }, [compare]);

  return { ...state, compare };
}
