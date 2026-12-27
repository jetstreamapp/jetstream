import {
  buildDescribeMetadataMap,
  fetchListMetadataForType,
  getMetadataLabelFromFullName,
  METADATA_TYPES_TO_OMIT,
} from '@jetstream/connected-ui';
import { logger } from '@jetstream/shared/client-logger';
import { JOB_CANCELED_ERROR_MESSAGE } from '@jetstream/shared/constants';
import { describeMetadata } from '@jetstream/shared/data';
import { useBrowserNotifications } from '@jetstream/shared/ui-utils';
import { getErrorMessage, orderObjectsBy, orderValues, unSanitizeXml } from '@jetstream/shared/utils';
import {
  ListMetadataResult,
  MetadataObject,
  OrgAlignmentRunSummaryCounts,
  OrgAlignmentSelectionMode,
  SalesforceOrgUi,
} from '@jetstream/types';
import { applicationCookieState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getProfileCompanions,
  OPTIONAL_PROFILE_COMPANION_METADATA_TYPES,
  PROFILE_COMPANION_METADATA_TYPES,
  PROFILE_METADATA_TYPE,
} from '../view-or-compare-metadata/profileRetrieve';
import { ChunkedRetrieveOptions, retrieveMetadataChunked } from '../view-or-compare-metadata/retrieveMetadataChunked';
import { FilePropertiesWithContent } from '../view-or-compare-metadata/viewOrCompareMetadataTypes';
import {
  getMetadataTypeComparability,
  isManagedListMetadataItem,
  PROFILE_TOO_LARGE_UNCOMPARABLE_REASON,
} from './orgAlignmentMetadataClassification';
import { ORG_ALIGNMENT_COMMON_METADATA_TYPES } from './orgAlignmentTypePresets';
import {
  OrgAlignmentComparisonOptions,
  OrgAlignmentComponentItem,
  OrgAlignmentProgress,
  OrgAlignmentTypeResult,
} from './orgAlignmentTypes';
import {
  aggregateSummaryCounts,
  buildFilePairsForComponent,
  buildTypeComparisonComponents,
  ComponentFileOptions,
  CONTAINER_PARENT_METADATA_TYPES,
  countComponentsByStatus,
  createEmptySummaryCounts,
  getComponentFilesByName,
  getComponentKey,
  getContainerParentType,
  getNormalizedListItemName,
  isIncompleteTypeResult,
  LIST_METADATA_CACHE_MAX_AGE_MS,
  ListMetadataSetDiffResult,
  setDiffListMetadata,
  swapTypeResultOrgs,
} from './orgAlignmentUtils';

/** The orgs and options of the comparison whose results are shown */
export interface OrgAlignmentActiveRun {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  options: OrgAlignmentComparisonOptions;
}

export interface RunOrgAlignmentParams extends OrgAlignmentActiveRun {
  skipRequestCache?: boolean;
  /** Called when the comparison finishes, and again each time failed types are retried */
  onComplete?: OrgAlignmentCompleteCallback;
}

export type OrgAlignmentCompleteCallback = (summary: OrgAlignmentRunSummaryCounts, results: OrgAlignmentTypeResult[]) => void;

interface ActiveRunContext extends OrgAlignmentActiveRun {
  skipRequestCache: boolean;
  sourceDescribeMap: Record<string, MetadataObject>;
  targetDescribeMap: Record<string, MetadataObject>;
}

function getListMetadataCacheOptions({ skipRequestCache }: Pick<ActiveRunContext, 'skipRequestCache'>) {
  return { skipRequestCache, skipCacheIfOlderThan: Date.now() - LIST_METADATA_CACHE_MAX_AGE_MS };
}

const INITIAL_PROGRESS: OrgAlignmentProgress = {
  running: false,
  completedTypes: 0,
  totalTypes: 0,
  phase: 'idle',
  detailMessage: '',
};

function resolveMetadataTypesToCompare(
  selectionMode: OrgAlignmentSelectionMode,
  selectedMetadataTypes: string[],
  sourceDescribeMap: Record<string, MetadataObject>,
  targetDescribeMap: Record<string, MetadataObject>,
): string[] {
  const allAvailableTypes = new Set([...Object.keys(sourceDescribeMap), ...Object.keys(targetDescribeMap)]);
  if (selectionMode === 'common') {
    return orderValues(
      ORG_ALIGNMENT_COMMON_METADATA_TYPES.filter((type) => allAvailableTypes.has(type) && !METADATA_TYPES_TO_OMIT.has(type)),
    );
  }
  if (selectionMode === 'all') {
    return orderValues(Array.from(allAvailableTypes).filter((type) => !METADATA_TYPES_TO_OMIT.has(type)));
  }
  return orderValues(selectedMetadataTypes.filter((type) => !METADATA_TYPES_TO_OMIT.has(type)));
}

/**
 * Types are compared in an order that lets later types use what earlier ones found:
 * parent files (e.g. CustomObject) come after the child types they contain, and profiles come last because
 * they are retrieved together with every component they refer to.
 */
export function getTypeProcessingRank(metadataType: string): number {
  if (metadataType === PROFILE_METADATA_TYPE) {
    return 2;
  }
  return CONTAINER_PARENT_METADATA_TYPES.has(metadataType) ? 1 : 0;
}

/**
 * How many types are compared at the same time. Every type makes requests to both orgs, and Salesforce only
 * serves a few slow requests per org at once (5 on Developer Edition and trial orgs).
 */
export const MAX_TYPES_COMPARED_IN_PARALLEL = 3;

/** Types of the same rank do not depend on each other and can be compared in parallel */
export function groupTypesByProcessingRank<T extends { type: string }>(typeEntries: T[]): T[][] {
  const groupsByRank = new Map<number, T[]>();
  for (const typeEntry of typeEntries) {
    const rank = getTypeProcessingRank(typeEntry.type);
    groupsByRank.set(rank, [...(groupsByRank.get(rank) ?? []), typeEntry]);
  }
  return Array.from(groupsByRank.entries())
    .sort(([rankA], [rankB]) => rankA - rankB)
    .map(([, group]) => group);
}

type OrgSide = 'source' | 'target';

const IN_FLIGHT_STATUSES = new Set<OrgAlignmentTypeResult['executionStatus']>(['pending', 'listing', 'retrieving', 'comparing']);

/**
 * How one metadata type must be retrieved from one org, given the types compared so far.
 * `uncomparableReason` is set when the type cannot be retrieved completely.
 */
export function getRetrieveOptionsForType(
  metadataType: string,
  side: OrgSide,
  typeResults: OrgAlignmentTypeResult[],
  /** Listings of the types a profile refers to that are not part of the comparison, see `listProfileCompanionsNotCompared` */
  companionsNotCompared: Record<string, ListMetadataResult[]> = {},
): { options: ChunkedRetrieveOptions; uncomparableReason?: string } {
  // Only the file contents are compared, the merged zip is never used
  const options: ChunkedRetrieveOptions = { buildZip: false };
  if (metadataType !== PROFILE_METADATA_TYPE) {
    return { options };
  }
  const listItemsByType: Record<string, ListMetadataResult[]> = { ...companionsNotCompared };
  for (const { type, executionStatus, sourceListItems, targetListItems } of typeResults) {
    if (executionStatus === 'complete') {
      listItemsByType[type] = side === 'source' ? sourceListItems : targetListItems;
    }
  }
  const companions = getProfileCompanions(listItemsByType);
  if (!companions) {
    return { options, uncomparableReason: PROFILE_TOO_LARGE_UNCOMPARABLE_REASON };
  }
  return { options: { ...options, profileCompanions: companions } };
}

interface ProfileCompanionListings extends Record<OrgSide, Record<string, ListMetadataResult[]>> {
  /** Types that could not be listed in one of the orgs, the profiles would come back without that access */
  failedTypes: string[];
  /** Like `failedTypes`, for types that profiles are compared without rather than not at all */
  omittedTypes: string[];
}

/**
 * A profile is only returned completely alongside the objects, classes, pages etc. it refers to. When some of
 * those types are not part of the comparison (or failed), they are listed here so the profiles still come back
 * complete, otherwise profiles that differ only in that access would be reported as the same.
 */
async function listProfileCompanionsNotCompared(
  context: ActiveRunContext,
  typeResults: OrgAlignmentTypeResult[],
  /** Checked between types so that a canceled comparison stops listing, the result is discarded by the caller */
  isCanceled: () => boolean,
): Promise<ProfileCompanionListings> {
  const comparedTypes = new Set(typeResults.filter(({ executionStatus }) => executionStatus === 'complete').map(({ type }) => type));
  const companions: Record<OrgSide, Record<string, ListMetadataResult[]>> = { source: {}, target: {} };
  const failedTypes = new Set<string>();
  const listType = async (side: OrgSide, metadataType: string) => {
    const describeItem = (side === 'source' ? context.sourceDescribeMap : context.targetDescribeMap)[metadataType];
    if (!describeItem) {
      return;
    }
    try {
      const { items, error } = await fetchListMetadataForType(
        side === 'source' ? context.sourceOrg : context.targetOrg,
        { type: metadataType, inFolder: Boolean(describeItem.inFolder) },
        getListMetadataCacheOptions(context),
      );
      if (error) {
        throw new Error(`${metadataType} could not be listed`);
      }
      if (items?.length) {
        companions[side][metadataType] = items;
      }
    } catch (ex) {
      logger.warn('[ORG ALIGNMENT][PROFILE COMPANION ERROR]', metadataType, ex);
      failedTypes.add(metadataType);
    }
  };
  for (const metadataType of PROFILE_COMPANION_METADATA_TYPES) {
    if (isCanceled()) {
      break;
    }
    if (!comparedTypes.has(metadataType)) {
      await Promise.all([listType('source', metadataType), listType('target', metadataType)]);
    }
  }
  const omittedTypes = Array.from(failedTypes).filter((metadataType) => OPTIONAL_PROFILE_COMPANION_METADATA_TYPES.has(metadataType));
  for (const metadataType of omittedTypes) {
    // Leaving it out of one org only would report the access that depends on it as a difference
    delete companions.source[metadataType];
    delete companions.target[metadataType];
    failedTypes.delete(metadataType);
  }
  return { ...companions, failedTypes: Array.from(failedTypes), omittedTypes };
}

/**
 * Completed types that used the results of the types being retried and have to be compared again with them:
 * the parent file of a child type, and profiles.
 */
export function getTypesToCompareAgain(retriedTypes: string[], typeResults: OrgAlignmentTypeResult[]): string[] {
  const completedTypes = new Set(typeResults.filter(({ executionStatus }) => executionStatus === 'complete').map(({ type }) => type));
  const typesToCompareAgain = new Set<string>();
  for (const retriedType of retriedTypes) {
    const parentType = getContainerParentType(retriedType);
    if (parentType && completedTypes.has(parentType)) {
      typesToCompareAgain.add(parentType);
    }
    if (PROFILE_COMPANION_METADATA_TYPES.has(retriedType) && completedTypes.has(PROFILE_METADATA_TYPE)) {
      typesToCompareAgain.add(PROFILE_METADATA_TYPE);
    }
  }
  return Array.from(typesToCompareAgain).filter((metadataType) => !retriedTypes.includes(metadataType));
}

/** Child components compared on their own are removed from their parent's file, see `removeSeparatelyComparedChildren` */
export function getComponentFileOptions(metadataType: string, typeResults: OrgAlignmentTypeResult[]): ComponentFileOptions {
  if (!CONTAINER_PARENT_METADATA_TYPES.has(metadataType)) {
    return {};
  }
  const separatelyComparedKeys = new Set<string>();
  for (const { type, components, sourceListItems, targetListItems } of typeResults) {
    components.forEach(({ key }) => separatelyComparedKeys.add(key));
    // Managed children that were skipped have no component. Left in the file, a different package version would
    // mark the object as different.
    for (const listItem of [...sourceListItems, ...targetListItems]) {
      if (isManagedListMetadataItem(listItem)) {
        separatelyComparedKeys.add(getComponentKey(type, getNormalizedListItemName(listItem)));
      }
    }
  }
  return { separatelyComparedKeys };
}

/** Narrows down what was listed to some components of the type */
function filterSetDiffByName(setDiff: ListMetadataSetDiffResult, componentNames: ReadonlySet<string>): ListMetadataSetDiffResult {
  return {
    ...setDiff,
    onlyInSource: setDiff.onlyInSource.filter((item) => componentNames.has(getNormalizedListItemName(item))),
    onlyInTarget: setDiff.onlyInTarget.filter((item) => componentNames.has(getNormalizedListItemName(item))),
    candidates: setDiff.candidates.filter(({ fullName }) => componentNames.has(fullName)),
    managedUncomparable: setDiff.managedUncomparable.filter(({ fullName }) => componentNames.has(fullName)),
  };
}

/**
 * A type that failed or was canceled has no results. What an earlier attempt found is dropped, it would otherwise
 * still be counted, exported and offered for deployment.
 */
function getIncompleteTypeResult(
  typeResult: OrgAlignmentTypeResult,
  outcome: Pick<OrgAlignmentTypeResult, 'executionStatus' | 'errorMessage'>,
): OrgAlignmentTypeResult {
  return {
    ...typeResult,
    ...outcome,
    progressMessage: undefined,
    notice: undefined,
    sourceListItems: [],
    targetListItems: [],
    components: [],
    counts: createEmptySummaryCounts(),
  };
}

const OUTDATED_COMPONENT_REASON = 'Changed since the comparison and has not been compared again yet.';

/** Some components of the type changed and could not be compared again, the rest of the results still stand */
function getTypeResultWithOutdatedComponents(
  typeResult: OrgAlignmentTypeResult,
  componentNames: ReadonlySet<string>,
  reason: string,
): OrgAlignmentTypeResult {
  const components = typeResult.components.map((component) =>
    componentNames.has(component.fullName)
      ? { ...component, status: 'uncomparable' as const, uncomparableReason: reason, isOutdated: true, files: [], filesLoaded: true }
      : component,
  );
  return {
    ...typeResult,
    executionStatus: 'complete',
    progressMessage: undefined,
    notice: reason,
    components,
    counts: countComponentsByStatus(components, typeResult.counts.managedSkipped),
  };
}

/**
 * Orchestrates org-wide metadata alignment, a few types at a time:
 * 1. Describes both orgs and classifies uncomparable types explicitly.
 * 2. Calls `listMetadata` on Org A and Org B and computes a set-diff first.
 * 3. Retrieves ONLY candidates present in both orgs using chunked retrieves (safe under 10,000 files).
 * 4. Supports live progress, clean cancellation, per-type retry, and lazy on-demand file loading.
 */
export function useOrgAlignmentCompare() {
  const isMounted = useRef(true);
  const runIdRef = useRef(0);
  const canceledRef = useRef(false);
  const activeRunContextRef = useRef<ActiveRunContext | null>(null);
  const onCompleteRef = useRef<OrgAlignmentCompleteCallback | undefined>(undefined);
  const typeResultsRef = useRef<OrgAlignmentTypeResult[]>([]);
  // Kept from the comparison so that opening a profile retrieves it the same way it was compared
  const profileCompanionsRef = useRef<Record<OrgSide, Record<string, ListMetadataResult[]>>>({ source: {}, target: {} });

  const [typeResults, setTypeResults] = useState<OrgAlignmentTypeResult[]>([]);
  const [progress, setProgress] = useState<OrgAlignmentProgress>(INITIAL_PROGRESS);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [lastCompletedAt, setLastCompletedAt] = useState<Date | null>(null);
  const [activeRun, setActiveRun] = useState<OrgAlignmentActiveRun | null>(null);

  const { serverUrl } = useAtomValue(applicationCookieState);
  const { notifyUser } = useBrowserNotifications(serverUrl);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
      canceledRef.current = true;
    };
  }, []);

  /**
   * The ref is the source of truth and is updated synchronously, so a type that has just finished is always
   * visible to the next type that is processed (profiles and parent files depend on the earlier results).
   */
  const replaceTypeResults = useCallback((getNext: (previous: OrgAlignmentTypeResult[]) => OrgAlignmentTypeResult[]) => {
    typeResultsRef.current = getNext(typeResultsRef.current);
    setTypeResults(typeResultsRef.current);
  }, []);

  const updateTypeResult = useCallback(
    (metadataType: string, updater: (prev: OrgAlignmentTypeResult) => OrgAlignmentTypeResult) => {
      replaceTypeResults((previous) => previous.map((entry) => (entry.type === metadataType ? updater(entry) : entry)));
    },
    [replaceTypeResults],
  );

  const processSingleType = useCallback(
    async (
      metadataType: string,
      inFolder: boolean,
      context: ActiveRunContext,
      runId: number,
      /** Only these components are compared, everything else the type has keeps its result */
      componentNames?: ReadonlySet<string>,
    ): Promise<void> => {
      const isStaleOrCanceled = () => !isMounted.current || canceledRef.current || runIdRef.current !== runId;
      const typeLabel = getMetadataLabelFromFullName(metadataType);

      if (isStaleOrCanceled()) {
        throw new Error(JOB_CANCELED_ERROR_MESSAGE);
      }

      updateTypeResult(metadataType, (prev) => ({
        ...prev,
        executionStatus: 'listing',
        errorMessage: undefined,
        progressMessage: 'Listing metadata in both orgs...',
      }));

      const sourceHasType = Boolean(context.sourceDescribeMap[metadataType]);
      const targetHasType = Boolean(context.targetDescribeMap[metadataType]);

      const [sourceListResult, targetListResult] = await Promise.all([
        sourceHasType
          ? fetchListMetadataForType(context.sourceOrg, { type: metadataType, inFolder }, getListMetadataCacheOptions(context))
          : Promise.resolve({ items: [] as ListMetadataResult[], error: null }),
        targetHasType
          ? fetchListMetadataForType(context.targetOrg, { type: metadataType, inFolder }, getListMetadataCacheOptions(context))
          : Promise.resolve({ items: [] as ListMetadataResult[], error: null }),
      ]);

      if (isStaleOrCanceled()) {
        throw new Error(JOB_CANCELED_ERROR_MESSAGE);
      }

      // An empty list would report every component of the other org as missing, and offer to deploy or delete it
      const listErrors = [
        sourceListResult.error ? `${context.sourceOrg.label}: ${sourceListResult.error}` : null,
        targetListResult.error ? `${context.targetOrg.label}: ${targetListResult.error}` : null,
      ].filter(Boolean);
      if (listErrors.length > 0) {
        throw new Error(`Salesforce could not list ${typeLabel}. ${listErrors.join(' ')}`);
      }

      const sourceListItems = sourceListResult.items || [];
      const targetListItems = targetListResult.items || [];
      const fullSetDiff = setDiffListMetadata(sourceListItems, targetListItems, {
        includeManaged: context.options.includeManaged,
      });
      const setDiff = componentNames ? filterSetDiffByName(fullSetDiff, componentNames) : fullSetDiff;

      let sourceRetrievedFiles: FilePropertiesWithContent[] = [];
      let targetRetrievedFiles: FilePropertiesWithContent[] = [];

      // Also needed for profiles that only exist in one org: nothing is retrieved for them now, but they are
      // retrieved when opened and would be shown without most of their access
      const hasProfilesToShow = setDiff.candidates.length > 0 || setDiff.onlyInSource.length > 0 || setDiff.onlyInTarget.length > 0;
      const profileCompanions =
        metadataType === PROFILE_METADATA_TYPE && hasProfilesToShow
          ? await listProfileCompanionsNotCompared(context, typeResultsRef.current, isStaleOrCanceled)
          : { source: {}, target: {}, failedTypes: [], omittedTypes: [] };
      if (isStaleOrCanceled()) {
        throw new Error(JOB_CANCELED_ERROR_MESSAGE);
      }
      // Comparing without them would report profiles that differ only in that access as the same. Failing the
      // type instead lets the user retry it.
      if (profileCompanions.failedTypes.length > 0) {
        throw new Error(
          `Profiles are only complete when retrieved together with the components they refer to, and these types could not be listed: ${profileCompanions.failedTypes.join(', ')}.`,
        );
      }
      if (metadataType === PROFILE_METADATA_TYPE) {
        profileCompanionsRef.current = { source: profileCompanions.source, target: profileCompanions.target };
      }
      const notice =
        profileCompanions.omittedTypes.length > 0
          ? `Compared without the access to ${profileCompanions.omittedTypes.join(', ')}, which Salesforce did not list.`
          : undefined;
      const sourceRetrieveConfig = getRetrieveOptionsForType(metadataType, 'source', typeResultsRef.current, profileCompanions.source);
      const targetRetrieveConfig = getRetrieveOptionsForType(metadataType, 'target', typeResultsRef.current, profileCompanions.target);
      const uncomparableReason = sourceRetrieveConfig.uncomparableReason ?? targetRetrieveConfig.uncomparableReason;

      if (setDiff.candidates.length > 0 && !uncomparableReason) {
        updateTypeResult(metadataType, (prev) => ({
          ...prev,
          executionStatus: 'retrieving',
          sourceListItems,
          targetListItems,
          progressMessage: `Retrieving ${setDiff.candidates.length} ${typeLabel} components that are in both orgs...`,
        }));

        const sourceCandidatePayload: Record<string, ListMetadataResult[]> = {
          [metadataType]: setDiff.candidates.map(({ source }) => source),
        };
        const targetCandidatePayload: Record<string, ListMetadataResult[]> = {
          [metadataType]: setDiff.candidates.map(({ target }) => target),
        };

        const [sourceRetrieve, targetRetrieve] = await Promise.all([
          retrieveMetadataChunked(context.sourceOrg, sourceCandidatePayload, {
            ...sourceRetrieveConfig.options,
            isCanceled: isStaleOrCanceled,
            onChunkProgress: ({ completedChunks, totalChunks }) => {
              if (!isStaleOrCanceled() && totalChunks > 1) {
                const chunkLabel = `Retrieving ${typeLabel}, part ${Math.min(completedChunks + 1, totalChunks)} of ${totalChunks}`;
                updateTypeResult(metadataType, (prev) => ({ ...prev, progressMessage: chunkLabel }));
              }
            },
          }),
          retrieveMetadataChunked(context.targetOrg, targetCandidatePayload, {
            ...targetRetrieveConfig.options,
            isCanceled: isStaleOrCanceled,
          }),
        ]);

        if (isStaleOrCanceled()) {
          throw new Error(JOB_CANCELED_ERROR_MESSAGE);
        }

        sourceRetrievedFiles = sourceRetrieve.fileProperties;
        targetRetrievedFiles = targetRetrieve.fileProperties;
      }

      updateTypeResult(metadataType, (prev) => ({
        ...prev,
        executionStatus: 'comparing',
        progressMessage: 'Comparing files...',
      }));

      const { components: comparedComponents } = buildTypeComparisonComponents(
        metadataType,
        setDiff,
        sourceRetrievedFiles,
        targetRetrievedFiles,
        {
          uncomparableReason,
          ...getComponentFileOptions(metadataType, typeResultsRef.current),
        },
      );

      updateTypeResult(metadataType, (prev) => {
        const components = componentNames
          ? orderObjectsBy([...prev.components.filter(({ fullName }) => !componentNames.has(fullName)), ...comparedComponents], 'fullName')
          : comparedComponents;
        return {
          ...prev,
          executionStatus: 'complete',
          sourceListItems,
          targetListItems,
          components,
          counts: countComponentsByStatus(components, setDiff.managedSkippedCount),
          errorMessage: undefined,
          progressMessage: undefined,
          notice,
        };
      });
    },
    [updateTypeResult],
  );

  /**
   * Compares the types a few at a time, one rank after the other, and resolves with how many were processed.
   * A type that fails is marked as failed and does not stop the others.
   */
  const processTypes = useCallback(
    async (
      typeEntries: OrgAlignmentTypeResult[],
      context: ActiveRunContext,
      runId: number,
      componentNamesByType?: ReadonlyMap<string, ReadonlySet<string>>,
    ): Promise<number> => {
      const isStaleOrCanceled = () => !isMounted.current || canceledRef.current || runIdRef.current !== runId;
      const activeTypeLabels = new Set<string>();
      let completedCount = 0;

      const reportProgress = () => {
        if (isStaleOrCanceled()) {
          return;
        }
        setProgress((prev) => ({
          ...prev,
          completedTypes: completedCount,
          detailMessage: activeTypeLabels.size > 0 ? `Comparing ${Array.from(activeTypeLabels).join(', ')}...` : prev.detailMessage,
        }));
      };

      for (const group of groupTypesByProcessingRank(typeEntries)) {
        const queue = [...group];
        const processQueue = async () => {
          while (!isStaleOrCanceled()) {
            const typeEntry = queue.shift();
            if (!typeEntry) {
              return;
            }
            const componentNames = componentNamesByType?.get(typeEntry.type);
            activeTypeLabels.add(typeEntry.typeLabel);
            reportProgress();
            try {
              await processSingleType(typeEntry.type, typeEntry.inFolder, context, runId, componentNames);
            } catch (ex) {
              if (getErrorMessage(ex) === JOB_CANCELED_ERROR_MESSAGE || isStaleOrCanceled()) {
                return;
              }
              logger.warn('[ORG ALIGNMENT][TYPE ERROR]', typeEntry.type, ex);
              // Messages from the Metadata API can contain XML entities
              const errorMessage = unSanitizeXml(getErrorMessage(ex));
              updateTypeResult(typeEntry.type, (prev) =>
                componentNames
                  ? getTypeResultWithOutdatedComponents(
                      prev,
                      componentNames,
                      `Changed since the comparison and could not be compared again: ${errorMessage}`,
                    )
                  : getIncompleteTypeResult(prev, { executionStatus: 'error', errorMessage }),
              );
            } finally {
              activeTypeLabels.delete(typeEntry.typeLabel);
            }
            completedCount += 1;
            reportProgress();
          }
        };
        await Promise.all(Array.from({ length: Math.min(MAX_TYPES_COMPARED_IN_PARALLEL, group.length) }, processQueue));
        if (isStaleOrCanceled()) {
          break;
        }
      }
      return completedCount;
    },
    [processSingleType, updateTypeResult],
  );

  /** Marks the types that were waiting or in progress when a run was canceled, so they can be retried */
  const markInFlightTypesCanceled = useCallback(
    (componentNamesByType?: ReadonlyMap<string, ReadonlySet<string>>) => {
      replaceTypeResults((previous) =>
        previous.map((entry) => {
          if (!IN_FLIGHT_STATUSES.has(entry.executionStatus)) {
            return entry;
          }
          const componentNames = componentNamesByType?.get(entry.type);
          return componentNames
            ? getTypeResultWithOutdatedComponents(entry, componentNames, OUTDATED_COMPONENT_REASON)
            : getIncompleteTypeResult(entry, { executionStatus: 'canceled', errorMessage: undefined });
        }),
      );
    },
    [replaceTypeResults],
  );

  const runComparison = useCallback(
    async ({ sourceOrg, targetOrg, options, skipRequestCache = false, onComplete }: RunOrgAlignmentParams) => {
      const runId = ++runIdRef.current;
      canceledRef.current = false;
      onCompleteRef.current = onComplete;
      activeRunContextRef.current = null;
      profileCompanionsRef.current = { source: {}, target: {} };
      setActiveRun({ sourceOrg, targetOrg, options });
      setFatalError(null);
      setLastCompletedAt(null);
      setTypeResults([]);
      typeResultsRef.current = [];
      setProgress({
        running: true,
        completedTypes: 0,
        totalTypes: 0,
        phase: 'describing',
        detailMessage: 'Checking which metadata types each org has...',
      });

      try {
        const [{ data: sourceDescribe }, { data: targetDescribe }] = await Promise.all([
          describeMetadata(sourceOrg),
          describeMetadata(targetOrg),
        ]);

        if (!isMounted.current || runIdRef.current !== runId) {
          return;
        }
        // Nothing has been compared yet, but the run still has to end or the page stays busy
        if (canceledRef.current) {
          setProgress({ ...INITIAL_PROGRESS, phase: 'canceled', detailMessage: 'Comparison canceled' });
          return;
        }

        const sourceDescribeMap = buildDescribeMetadataMap(sourceDescribe);
        const targetDescribeMap = buildDescribeMetadataMap(targetDescribe);

        const context: ActiveRunContext = {
          sourceOrg,
          targetOrg,
          options,
          skipRequestCache,
          sourceDescribeMap,
          targetDescribeMap,
        };
        activeRunContextRef.current = context;

        const typesToProcess = resolveMetadataTypesToCompare(
          options.selectionMode,
          options.customMetadataTypes,
          sourceDescribeMap,
          targetDescribeMap,
        );

        const initialResults: OrgAlignmentTypeResult[] = typesToProcess.map((metadataType) => {
          const comparability = getMetadataTypeComparability(metadataType);
          const describeObj = sourceDescribeMap[metadataType] || targetDescribeMap[metadataType];
          return {
            type: metadataType,
            typeLabel: getMetadataLabelFromFullName(metadataType),
            inFolder: Boolean(describeObj?.inFolder),
            executionStatus: comparability.comparable ? 'pending' : 'uncomparable',
            uncomparableReason: comparability.reason,
            sourceListItems: [],
            targetListItems: [],
            components: [],
            counts: createEmptySummaryCounts(),
          };
        });

        typeResultsRef.current = initialResults;
        setTypeResults(initialResults);

        const comparableTypes = initialResults.filter(({ executionStatus }) => executionStatus === 'pending');
        setProgress({
          running: true,
          completedTypes: 0,
          totalTypes: comparableTypes.length,
          phase: 'processing',
          detailMessage: `Preparing to compare ${comparableTypes.length} metadata types...`,
        });

        const completedCount = await processTypes(comparableTypes, context, runId);

        if (!isMounted.current || runIdRef.current !== runId) {
          return;
        }

        if (canceledRef.current) {
          markInFlightTypesCanceled();
          setProgress((prev) => ({
            ...prev,
            running: false,
            phase: 'canceled',
            detailMessage: `Canceled after ${completedCount} of ${comparableTypes.length} types`,
          }));
          return;
        }

        const finishedAt = new Date();
        setLastCompletedAt(finishedAt);
        setProgress({
          running: false,
          completedTypes: comparableTypes.length,
          totalTypes: comparableTypes.length,
          phase: 'complete',
          detailMessage: 'Comparison complete',
        });

        const summary = aggregateSummaryCounts(typeResultsRef.current);
        onComplete?.(summary, typeResultsRef.current);
        const incompleteTypesCount = typeResultsRef.current.filter(isIncompleteTypeResult).length;
        notifyUser(incompleteTypesCount > 0 ? 'Org alignment comparison finished with errors' : 'Org alignment comparison finished', {
          body: `${incompleteTypesCount > 0 ? `${incompleteTypesCount} metadata types failed, ` : ''}${summary.different} different, ${summary.onlyInSource} only in ${sourceOrg.label}, ${summary.onlyInTarget} only in ${targetOrg.label}`,
          tag: 'org-alignment',
        });
      } catch (ex) {
        if (!isMounted.current || runIdRef.current !== runId) {
          return;
        }
        if (getErrorMessage(ex) === JOB_CANCELED_ERROR_MESSAGE || canceledRef.current) {
          setProgress((prev) => ({
            ...prev,
            running: false,
            phase: 'canceled',
            detailMessage: 'Comparison canceled',
          }));
          return;
        }
        logger.error('[ORG ALIGNMENT][FATAL ERROR]', ex);
        setFatalError(getErrorMessage(ex));
        setProgress({
          ...INITIAL_PROGRESS,
          phase: 'idle',
        });
      }
    },
    [markInFlightTypesCanceled, notifyUser, processTypes],
  );

  /** Compares some types of the finished comparison again, or only the given components of them */
  const compareTypesAgain = useCallback(
    async (
      metadataTypes: ReadonlySet<string>,
      {
        componentNamesByType,
        skipRequestCache,
      }: { componentNamesByType?: ReadonlyMap<string, ReadonlySet<string>>; skipRequestCache?: boolean } = {},
    ) => {
      const context = activeRunContextRef.current;
      const targets = typeResultsRef.current.filter(({ type }) => metadataTypes.has(type));
      if (!context || targets.length === 0) {
        return;
      }
      const runId = ++runIdRef.current;
      canceledRef.current = false;
      if (componentNamesByType) {
        // From the start rather than once they were compared: until then they would still be offered for deployment
        // based on what was in the orgs before
        replaceTypeResults((previous) =>
          previous.map((typeResult) => {
            const componentNames = metadataTypes.has(typeResult.type) && componentNamesByType.get(typeResult.type);
            return componentNames ? getTypeResultWithOutdatedComponents(typeResult, componentNames, OUTDATED_COMPONENT_REASON) : typeResult;
          }),
        );
      }
      setProgress({
        running: true,
        completedTypes: 0,
        totalTypes: targets.length,
        phase: 'processing',
        detailMessage: `Comparing ${targets.length} metadata ${targets.length === 1 ? 'type' : 'types'} again...`,
      });

      const completedCount = await processTypes(
        targets,
        { ...context, skipRequestCache: skipRequestCache ?? context.skipRequestCache },
        runId,
        componentNamesByType,
      );

      if (!isMounted.current || runIdRef.current !== runId) {
        return;
      }

      if (canceledRef.current) {
        markInFlightTypesCanceled(componentNamesByType);
      } else {
        // Most of the results are still from the comparison, which keeps its time. A comparison that was canceled has none yet.
        setLastCompletedAt((previous) => previous ?? new Date());
        onCompleteRef.current?.(aggregateSummaryCounts(typeResultsRef.current), typeResultsRef.current);
      }

      setProgress({
        running: false,
        completedTypes: completedCount,
        totalTypes: targets.length,
        phase: canceledRef.current ? 'canceled' : 'complete',
        detailMessage: canceledRef.current ? 'Canceled before every type was compared again' : 'Comparison complete',
      });
    },
    [markInFlightTypesCanceled, processTypes, replaceTypeResults],
  );

  const retryTypes = useCallback(
    (metadataTypes: string[]) =>
      compareTypesAgain(new Set([...metadataTypes, ...getTypesToCompareAgain(metadataTypes, typeResultsRef.current)])),
    [compareTypesAgain],
  );

  /**
   * Compares components again after they were deployed or deleted, using what is in the orgs now. Only the given
   * components are retrieved, comparing their whole types again could take as long as the original comparison.
   */
  const refreshComponents = useCallback(
    (componentNamesByType: ReadonlyMap<string, ReadonlySet<string>>) => {
      const completedTypes = typeResultsRef.current.filter(({ executionStatus }) => executionStatus === 'complete').map(({ type }) => type);
      return compareTypesAgain(new Set(completedTypes.filter((type) => componentNamesByType.has(type))), {
        componentNamesByType,
        skipRequestCache: true,
      });
    },
    [compareTypesAgain],
  );

  const cancelComparison = useCallback(() => {
    canceledRef.current = true;
    setProgress((prev) => ({
      ...prev,
      detailMessage: 'Canceling after current request...',
    }));
  }, []);

  /**
   * Lazily retrieve file contents for a component that has none (one-sided components, and matching ones whose
   * content was released) when a user opens it in the diff viewer, caching the retrieved files onto the component row.
   */
  const loadComponentFilesOnDemand = useCallback(
    async (component: OrgAlignmentComponentItem): Promise<OrgAlignmentComponentItem> => {
      const context = activeRunContextRef.current;
      if (!context || component.filesLoaded) {
        return component;
      }
      const runId = runIdRef.current;

      const retrieveFromOrg = async (org: SalesforceOrgUi, item: ListMetadataResult | undefined, side: OrgSide) => {
        if (!item) {
          return [];
        }
        // A profile that is too large to retrieve completely is still shown, with whatever Salesforce returns for it alone
        const { options, uncomparableReason } = getRetrieveOptionsForType(
          component.type,
          side,
          typeResultsRef.current,
          profileCompanionsRef.current[side],
        );
        const { fileProperties } = await retrieveMetadataChunked(
          org,
          { [component.type]: [item] },
          uncomparableReason ? { buildZip: false } : options,
        );
        const componentNames = new Set([component.fullName]);
        const filesByComponent = getComponentFilesByName(
          fileProperties,
          componentNames,
          component.type,
          getComponentFileOptions(component.type, typeResultsRef.current),
        );
        return filesByComponent.get(component.fullName) ?? [];
      };

      const [sourceFiles, targetFiles] = await Promise.all([
        retrieveFromOrg(context.sourceOrg, component.sourceItem, 'source'),
        retrieveFromOrg(context.targetOrg, component.targetItem, 'target'),
      ]);
      const { files, allMatch, unreadableReason } = buildFilePairsForComponent(sourceFiles, targetFiles);
      // Either org may have changed since the comparison, the status has to agree with the content being shown
      const isCompared = component.status === 'same' || component.status === 'different';
      const comparedStatus = allMatch ? ('same' as const) : ('different' as const);

      const updatedComponent: OrgAlignmentComponentItem = {
        ...component,
        status: isCompared && !unreadableReason ? comparedStatus : component.status,
        files,
        filesLoaded: true,
      };

      // The files belong to the comparison they were requested for, which may have been replaced in the meantime
      if (!isMounted.current || runIdRef.current !== runId) {
        return updatedComponent;
      }

      updateTypeResult(component.type, (prev) => {
        const components = prev.components.map((entry) => (entry.key === component.key ? updatedComponent : entry));
        return { ...prev, components, counts: countComponentsByStatus(components, prev.counts.managedSkipped) };
      });

      return updatedComponent;
    },
    [updateTypeResult],
  );

  /** Turns the results around when the user swaps the orgs, comparing the same two orgs again would find the same */
  const swapOrgs = useCallback(() => {
    // Anything still being retrieved belongs to the previous arrangement
    runIdRef.current += 1;
    // A saved comparison describes the orgs the way they were
    onCompleteRef.current = undefined;
    const context = activeRunContextRef.current;
    if (context) {
      activeRunContextRef.current = {
        ...context,
        sourceOrg: context.targetOrg,
        targetOrg: context.sourceOrg,
        sourceDescribeMap: context.targetDescribeMap,
        targetDescribeMap: context.sourceDescribeMap,
      };
    }
    profileCompanionsRef.current = { source: profileCompanionsRef.current.target, target: profileCompanionsRef.current.source };
    setActiveRun((previous) => (previous ? { ...previous, sourceOrg: previous.targetOrg, targetOrg: previous.sourceOrg } : previous));
    replaceTypeResults((previous) => previous.map(swapTypeResultOrgs));
  }, [replaceTypeResults]);

  const reset = useCallback(() => {
    runIdRef.current += 1;
    canceledRef.current = true;
    activeRunContextRef.current = null;
    profileCompanionsRef.current = { source: {}, target: {} };
    setActiveRun(null);
    onCompleteRef.current = undefined;
    typeResultsRef.current = [];
    setTypeResults([]);
    setProgress(INITIAL_PROGRESS);
    setFatalError(null);
    setLastCompletedAt(null);
  }, []);

  return {
    typeResults,
    progress,
    fatalError,
    lastCompletedAt,
    activeRun,
    runComparison,
    retryTypes,
    refreshComponents,
    swapOrgs,
    cancelComparison,
    loadComponentFilesOnDemand,
    reset,
  };
}
