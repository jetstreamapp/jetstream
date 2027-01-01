import { logger } from '@jetstream/shared/client-logger';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { useCallback, useEffect, useRef, useState } from 'react';
import { computePermissionDifferences, getComparisonCoverage } from './utils/compute-permission-differences';
import {
  loadPermissionSnapshot,
  PermissionComparisonCanceledError,
  PermissionSnapshotCatalog,
  PermissionSnapshotProgress,
} from './utils/load-permission-snapshot';
import type {
  PermissionComparisonCoverage,
  PermissionDifferenceCategory,
  PermissionDifferencesByCategory,
  PermissionSetMatch,
  PermissionSnapshot,
} from './utils/permission-comparison-types';

export interface PermissionComparisonState {
  loading: boolean;
  /** What each org is doing right now, shown while loading. The source has none when only the target is read again. */
  sourceProgress: PermissionSnapshotProgress | null;
  targetProgress: PermissionSnapshotProgress | null;
  isTargetOnly: boolean;
  errorMessage: string | null;
  differences: PermissionDifferencesByCategory | null;
  /** Anything that could not be read or confirmed in either org */
  warnings: string[];
  /** How much of each compared category could be read */
  coverage: ReadonlyMap<PermissionDifferenceCategory, PermissionComparisonCoverage>;
  sourceReadAt: Date | null;
  /** Later than `sourceReadAt` when only the target was read again */
  targetReadAt: Date | null;
}

const INITIAL_STATE: PermissionComparisonState = {
  loading: true,
  sourceProgress: null,
  targetProgress: null,
  isTargetOnly: false,
  errorMessage: null,
  differences: null,
  warnings: [],
  coverage: new Map(),
  sourceReadAt: null,
  targetReadAt: null,
};

export interface UsePermissionComparisonOptions {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi | null;
  matches: PermissionSetMatch[];
  sobjects: string[];
  categories: PermissionDifferenceCategory[];
  /** Object api name => label */
  objectLabels: ReadonlyMap<string, string>;
}

/**
 * Reads the permissions of the matched profiles and permission sets from both orgs and computes what differs.
 *
 * `compare` reads both orgs again. After changes were applied, `compare({ targetOnly: true })` keeps what was read from the
 * source, which those changes cannot have affected. Both resolve to the new differences, or to null when the run failed or
 * was replaced by a newer one.
 */
export function usePermissionComparison({
  sourceOrg,
  targetOrg,
  matches,
  sobjects,
  categories,
  objectLabels,
}: UsePermissionComparisonOptions) {
  const [state, setState] = useState<PermissionComparisonState>(INITIAL_STATE);
  // Each run gets an id so a superseded or unmounted run can neither update state nor keep querying
  const activeRunId = useRef(0);
  /** What the last complete run read, only valid for the same orgs, matches and scope */
  const previousRead = useRef<{ source: PermissionSnapshot; sourceReadAt: Date; targetCatalog: PermissionSnapshotCatalog } | null>(null);

  // Org objects are replaced whenever the org list refreshes. Reading them through a ref keeps that from restarting
  // the comparison, which only depends on which two orgs are being compared.
  const latest = useRef({ sourceOrg, targetOrg, objectLabels });
  useEffect(() => {
    latest.current = { sourceOrg, targetOrg, objectLabels };
  });
  const sourceOrgId = sourceOrg.uniqueId;
  const targetOrgId = targetOrg?.uniqueId || null;

  const compare = useCallback(
    async ({ targetOnly = false }: { targetOnly?: boolean } = {}): Promise<PermissionDifferencesByCategory | null> => {
      const { sourceOrg, targetOrg, objectLabels } = latest.current;
      if (!targetOrg || !matches.length) {
        return null;
      }
      const runId = ++activeRunId.current;
      const startedAt = new Date();
      const isCanceled = () => activeRunId.current !== runId;
      const reusable = targetOnly ? previousRead.current : null;
      setState((prevState) => ({
        ...prevState,
        loading: true,
        errorMessage: null,
        sourceProgress: null,
        targetProgress: null,
        isTargetOnly: !!reusable,
      }));

      try {
        const [source, target] = await Promise.all([
          reusable?.source ||
            loadPermissionSnapshot(
              sourceOrg,
              matches.map(({ key, label, source }) => ({ id: source.Id, key, label })),
              {
                categories,
                sobjects,
                isCanceled,
                onProgress: (sourceProgress) => !isCanceled() && setState((prevState) => ({ ...prevState, sourceProgress })),
              },
            ).then(({ snapshot }) => snapshot),
          loadPermissionSnapshot(
            targetOrg,
            matches.map(({ key, label, target }) => ({ id: target.Id, key, label })),
            {
              categories,
              sobjects,
              previousCatalog: reusable?.targetCatalog,
              isCanceled,
              onProgress: (targetProgress) => !isCanceled() && setState((prevState) => ({ ...prevState, targetProgress })),
            },
          ),
        ]);
        if (isCanceled()) {
          return null;
        }
        const sourceReadAt = reusable?.sourceReadAt || startedAt;
        const differences = computePermissionDifferences(matches, source, target.snapshot, objectLabels);
        previousRead.current = { source, sourceReadAt, targetCatalog: target.catalog };
        setState({
          ...INITIAL_STATE,
          loading: false,
          differences,
          warnings: [...source.warnings, ...target.snapshot.warnings],
          coverage: getComparisonCoverage(categories, source, target.snapshot),
          sourceReadAt,
          targetReadAt: startedAt,
        });
        return differences;
      } catch (ex) {
        if (isCanceled() || ex instanceof PermissionComparisonCanceledError) {
          return null;
        }
        // Superseding this run stops the other org's snapshot from continuing to page through queries behind the error
        activeRunId.current++;
        logger.warn('[PERMISSION COMPARISON] failed', ex);
        setState({ ...INITIAL_STATE, loading: false, errorMessage: getErrorMessage(ex) });
        return null;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sourceOrgId, targetOrgId, matches, sobjects, categories],
  );

  useEffect(() => {
    previousRead.current = null;
    compare();
    return () => {
      activeRunId.current++;
    };
  }, [compare]);

  return { ...state, compare };
}
