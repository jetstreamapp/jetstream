import { css } from '@emotion/react';
import { TITLES } from '@jetstream/shared/constants';
import { getLocalStore, hasLocalStore } from '@jetstream/shared/data';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { formatNumber, useTitle } from '@jetstream/shared/ui-utils';
import { getErrorMessage, orderObjectsBy } from '@jetstream/shared/utils';
import {
  DeployOptions,
  DeployResult,
  ListItem,
  ListMetadataResult,
  OrgAlignmentRunSummaryCounts,
  OrgAlignmentSavedComparison,
  OrgAlignmentSelectionMode,
  SalesforceOrgUi,
  UiTabSection,
} from '@jetstream/types';
import {
  ButtonGroupContainer,
  ConfirmationModalPromise,
  DisabledReasonButton,
  DropDown,
  EmptyState,
  Icon,
  Page,
  PageHeader,
  PageHeaderActions,
  PageHeaderRow,
  PageHeaderTitle,
  RadioButton,
  RadioGroup,
  ScopedNotification,
  Tabs,
  TabsRef,
  Toast,
  Tooltip,
  useEscapeToCloseLayer,
} from '@jetstream/ui';
import { ConfirmPageChange, ProFeaturePaywall, RequireMetadataApiBanner } from '@jetstream/ui-core';
import {
  orgAlignmentAccessState,
  salesforceOrgsById,
  salesforceOrgsState,
  selectedOrgStateWithoutPlaceholder,
  useOperationAccess,
} from '@jetstream/ui/app-state';
import { hasDexieDb, orgAlignmentDb } from '@jetstream/ui/db';
import { useAtomValue } from 'jotai';
import { Fragment, FunctionComponent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import DeleteMetadataModal from '../delete-metadata/DeleteMetadataModal';
import DownloadPackageWithFileSelector from '../utils/DownloadPackageWithFileSelector';
import { ALL_TYPES_FILTER, ANY_TIME_FILTER, OrgAlignmentComponentsTable } from './OrgAlignmentComponentsTable';
import OrgAlignmentDeployModal from './OrgAlignmentDeployModal';
import OrgAlignmentDiffModal from './OrgAlignmentDiffModal';
import { OrgAlignmentExportMenu } from './OrgAlignmentExportMenu';
import { OrgAlignmentProgressBar } from './OrgAlignmentProgressBar';
import OrgAlignmentSavedComparisonsModal from './OrgAlignmentSavedComparisonsModal';
import { OrgAlignmentSetup } from './OrgAlignmentSetup';
import { OrgAlignmentStatusCards } from './OrgAlignmentStatusCards';
import { OrgAlignmentSummaryTable } from './OrgAlignmentSummaryTable';
import OrgAlignmentTypeSelectorModal from './OrgAlignmentTypeSelectorModal';
import { ORG_ALIGNMENT_COMMON_METADATA_TYPES } from './orgAlignmentTypePresets';
import {
  OrgAlignmentComparisonOptions,
  OrgAlignmentComponentItem,
  OrgAlignmentDeployDirection,
  OrgAlignmentDiffStatus,
  OrgAlignmentStatusFilter,
} from './orgAlignmentTypes';
import {
  aggregateSummaryCounts,
  componentsToListMetadataMap,
  getComponentNamesChangedByDeploy,
  getDeployFromAndTo,
  getDistinctOrgLabels,
  getFailedComponentKeys,
  getOverwrittenTargetComponentsMap,
  getStatusLabel,
  hasDeployToItemChanged,
  isComponentDeletableInDirection,
  isComponentDeployableInDirection,
  isDifference,
  isIncompleteTypeResult,
  isModifiedSince,
  isSameComparisonScope,
  isSameSalesforceOrg,
  withDeployToItem,
} from './orgAlignmentUtils';
import { fetchCurrentItems } from './useDeployTargetCheck';
import { useOrgAlignmentCompare } from './useOrgAlignmentCompare';

/** Everything that defines a comparison run, the saved comparisons store the same values */
interface OrgAlignmentRun {
  sourceOrg: SalesforceOrgUi | null;
  targetOrg: SalesforceOrgUi | null;
  options: OrgAlignmentComparisonOptions;
  savedKey: string | null;
  /** Get the list of components from Salesforce again instead of using what Jetstream remembers */
  skipRequestCache?: boolean;
}

/** Deleting starts with a validation, the same as deploying does */
const DELETE_OPTIONS: DeployOptions = {
  allowMissingFiles: false,
  autoUpdatePackage: false,
  checkOnly: true,
  ignoreWarnings: false,
  purgeOnDelete: false,
  rollbackOnError: true,
  singlePackage: true,
  testLevel: undefined,
  runTests: [],
};

const COMPONENT_STATUSES: OrgAlignmentDiffStatus[] = ['different', 'onlyInSource', 'onlyInTarget', 'same', 'uncomparable'];

const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;

const LAST_OPTIONS_STORAGE_KEY = 'ORG_ALIGNMENT_LAST_OPTIONS';
const SELECTION_MODES: OrgAlignmentSelectionMode[] = ['common', 'all', 'custom'];

/** The options of the last comparison, so the page opens with the metadata types the user works with */
async function getLastUsedOptions(): Promise<OrgAlignmentComparisonOptions | null> {
  if (!hasLocalStore()) {
    return null;
  }
  try {
    const saved = await getLocalStore().getItem<Partial<OrgAlignmentComparisonOptions>>(LAST_OPTIONS_STORAGE_KEY);
    if (!saved?.selectionMode || !SELECTION_MODES.includes(saved.selectionMode) || !Array.isArray(saved.customMetadataTypes)) {
      return null;
    }
    return {
      selectionMode: saved.selectionMode,
      customMetadataTypes: saved.customMetadataTypes,
      includeManaged: Boolean(saved.includeManaged),
    };
  } catch {
    return null;
  }
}

/** The options that decide the outcome of a comparison, in the shape they are saved in */
function getComparisonScope({ selectionMode, customMetadataTypes, includeManaged }: OrgAlignmentComparisonOptions) {
  return {
    selectionMode,
    selectedMetadataTypes: selectionMode === 'custom' ? customMetadataTypes : [],
    includeManaged,
  };
}

function saveLastUsedOptions(options: OrgAlignmentComparisonOptions) {
  if (hasLocalStore()) {
    getLocalStore()
      .setItem(LAST_OPTIONS_STORAGE_KEY, options)
      .catch(() => undefined);
  }
}

const MAX_ORG_LABEL_LENGTH = 26;
const ORG_LABEL_START_LENGTH = 9;

/**
 * The name of an org, shortened in the middle when it is long. Orgs are often named after their username, and the
 * usernames of a company's sandboxes only differ at the end.
 */
const ShortOrgLabel: FunctionComponent<{ label: string }> = ({ label }) => {
  if (label.length <= MAX_ORG_LABEL_LENGTH) {
    return label;
  }
  const endLength = MAX_ORG_LABEL_LENGTH - ORG_LABEL_START_LENGTH - 1;
  return (
    <Fragment>
      <span title={label} aria-hidden>
        {label.slice(0, ORG_LABEL_START_LENGTH)}…{label.slice(-endLength)}
      </span>
      <span className="slds-assistive-text">{label}</span>
    </Fragment>
  );
};

/** Org Alignment is paid-only, see `orgAlignmentAccessState` */
export const OrgAlignment: FunctionComponent = () => {
  useTitle(TITLES.ORG_ALIGNMENT);
  const { hasOrgAlignmentAccess } = useAtomValue(orgAlignmentAccessState);
  if (!hasOrgAlignmentAccess) {
    return (
      <ProFeaturePaywall
        featureLabel="Org Alignment"
        docsPath={APP_ROUTES.ORG_ALIGNMENT.DOCS}
        description={
          <Fragment>
            Find out how two orgs have drifted apart, and bring them back in line.
            <ul className="slds-list_dotted slds-text-align_left slds-m-vertical_small">
              <li>Compare all of the metadata of two orgs in one pass, no components to pick first.</li>
              <li>See what exists in only one org and review what is different side by side.</li>
              <li>Deploy the differences you choose in either direction, after a dependency check, a backup and a validation.</li>
              <li>Export a report for release reviews and audits, and save comparisons to run them again.</li>
            </ul>
            Comparing individual components in Deploy and Compare Metadata remains free.
          </Fragment>
        }
      />
    );
  }
  return <OrgAlignmentPage />;
};

const OrgAlignmentPage: FunctionComponent = () => {
  const deployAccess = useOperationAccess('metadata.deploy');

  const allOrgs = useAtomValue(salesforceOrgsState);
  const orgsById = useAtomValue(salesforceOrgsById);
  const defaultSelectedOrg = useAtomValue(selectedOrgStateWithoutPlaceholder);

  // `undefined` defers to the globally selected org until the user picks Org A explicitly
  const [userSelectedSourceOrg, setUserSelectedSourceOrg] = useState<SalesforceOrgUi | null | undefined>(undefined);
  const sourceOrg = userSelectedSourceOrg === undefined ? (defaultSelectedOrg ?? null) : userSelectedSourceOrg;
  const setSourceOrg = setUserSelectedSourceOrg;
  const [targetOrg, setTargetOrg] = useState<SalesforceOrgUi | null>(null);
  const [comparisonOptions, setComparisonOptions] = useState<OrgAlignmentComparisonOptions>(() => ({
    selectionMode: 'common',
    customMetadataTypes: [...ORG_ALIGNMENT_COMMON_METADATA_TYPES],
    includeManaged: false,
  }));

  const [savedComparisons, setSavedComparisons] = useState<OrgAlignmentSavedComparison[]>([]);
  const [activeSavedKey, setActiveSavedKey] = useState<string | null>(null);
  const savedComparisonsRef = useRef(savedComparisons);
  useEffect(() => {
    savedComparisonsRef.current = savedComparisons;
  }, [savedComparisons]);

  const [typeSelectorModalOpen, setTypeSelectorModalOpen] = useState(false);
  const [savedModalMode, setSavedModalMode] = useState<'BROWSE' | 'SAVE' | null>(null);
  // Components being viewed are kept by key and read from the results, so that their status and files stay
  // current when the content is retrieved or the comparison is re-evaluated while the modal is open
  const [activeDiffKey, setActiveDiffKey] = useState<string | null>(null);
  // The components that can be viewed without closing the modal: several selected ones are listed in a tree next to
  // the comparison, otherwise it moves through the list that was on screen when it was opened
  const [diffComponentKeys, setDiffComponentKeys] = useState<{ keys: string[]; showTree: boolean }>({ keys: [], showTree: false });
  const [deployModal, setDeployModal] = useState<{
    components: OrgAlignmentComponentItem[];
    direction: OrgAlignmentDeployDirection;
  } | null>(null);

  const [deleteModal, setDeleteModal] = useState<{
    components: OrgAlignmentComponentItem[];
    org: SalesforceOrgUi;
    /** The org that does not have the components */
    otherOrg: SalesforceOrgUi;
    direction: OrgAlignmentDeployDirection;
    metadata: Record<string, ListMetadataResult[]>;
  } | null>(null);
  const deleteResultsRef = useRef<DeployResult | null>(null);

  const [deployDirection, setDeployDirection] = useState<OrgAlignmentDeployDirection>('A_TO_B');
  const [selectedComponentKeys, setSelectedComponentKeys] = useState<Set<string>>(() => new Set());
  const [statusFilter, setStatusFilter] = useState<OrgAlignmentStatusFilter>('DIFFERENCES');
  const [typeFilter, setTypeFilter] = useState<string>(ALL_TYPES_FILTER);
  const [modifiedFilter, setModifiedFilter] = useState<{ value: string; since: Date | null }>({ value: ANY_TIME_FILTER, since: null });
  const [componentSearch, setComponentSearch] = useState('');
  // What the table shows, in its order. Searching, sorting and the column filters happen inside of the table.
  const [visibleComponents, setVisibleComponents] = useState<OrgAlignmentComponentItem[] | null>(null);
  // The setup section is collapsed once a comparison starts so the results get the room
  const [setupCollapsed, setSetupCollapsed] = useState(false);
  // Which org the selected components are being downloaded from, A_TO_B is the source org
  const [downloadPackageFrom, setDownloadPackageFrom] = useState<OrgAlignmentDeployDirection | null>(null);
  const [resultsFullScreen, setResultsFullScreen] = useState(false);

  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const tabsRef = useRef<TabsRef>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  useEscapeToCloseLayer(resultsFullScreen, () => setResultsFullScreen(false), { getLayerElement: () => resultsRef.current });

  const {
    typeResults,
    progress,
    fatalError,
    lastCompletedAt,
    // The options can be changed after a comparison, the results on screen still belong to the ones it ran with
    activeRun,
    runComparison,
    retryTypes,
    refreshComponents,
    swapOrgs,
    cancelComparison,
    loadComponentFilesOnDemand,
    reset: resetComparison,
  } = useOrgAlignmentCompare();

  const orgLabels = useMemo(() => getDistinctOrgLabels(sourceOrg, targetOrg), [sourceOrg, targetOrg]);
  const hasResults = typeResults.length > 0;

  const refreshSavedComparisons = useCallback(async () => {
    if (!hasDexieDb()) {
      return;
    }
    try {
      const items = await orgAlignmentDb.getAll();
      setSavedComparisons(items);
    } catch {
      // ignore if IndexedDB is unavailable in test/private browsing
    }
  }, []);

  useEffect(() => {
    if (!hasDexieDb()) {
      return;
    }
    let active = true;
    orgAlignmentDb
      .getAll()
      .then((items) => {
        if (active) {
          setSavedComparisons(items);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    getLastUsedOptions().then((lastUsedOptions) => {
      if (active && lastUsedOptions) {
        setComparisonOptions(lastUsedOptions);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const targetOrgOptions = useMemo(
    () => (sourceOrg ? allOrgs.filter((org) => !isSameSalesforceOrg(org, sourceOrg)) : allOrgs),
    [allOrgs, sourceOrg],
  );

  const sourceOrgOptions = useMemo(
    () => (targetOrg ? allOrgs.filter((org) => !isSameSalesforceOrg(org, targetOrg)) : allOrgs),
    [allOrgs, targetOrg],
  );

  const summaryCounts = useMemo<OrgAlignmentRunSummaryCounts>(() => aggregateSummaryCounts(typeResults), [typeResults]);

  const allComponents = useMemo(() => typeResults.flatMap((typeResult) => typeResult.components), [typeResults]);

  const { activeDiffComponent, diffTreeComponents } = useMemo(() => {
    if (!activeDiffKey) {
      return { activeDiffComponent: null, diffTreeComponents: null };
    }
    const componentsByKey = new Map(allComponents.map((component) => [component.key, component]));
    return {
      activeDiffComponent: componentsByKey.get(activeDiffKey) ?? null,
      diffTreeComponents: diffComponentKeys.showTree
        ? diffComponentKeys.keys
            .map((key) => componentsByKey.get(key))
            .filter((component): component is OrgAlignmentComponentItem => Boolean(component))
        : null,
    };
  }, [activeDiffKey, allComponents, diffComponentKeys]);

  const outdatedComponents = useMemo(() => allComponents.filter(({ isOutdated }) => isOutdated), [allComponents]);

  const failedTypeNames = useMemo(() => typeResults.filter(isIncompleteTypeResult).map(({ type }) => type), [typeResults]);

  const folderTypes = useMemo(() => new Set(typeResults.filter(({ inFolder }) => inFolder).map(({ type }) => type)), [typeResults]);

  const uncomparableTypesCount = useMemo(
    () => typeResults.filter(({ executionStatus }) => executionStatus === 'uncomparable').length,
    [typeResults],
  );

  // Build destination inventory map for dependency checking based on chosen deploy direction
  const getDestinationInventoryByType = useCallback(
    (direction: OrgAlignmentDeployDirection): Record<string, ListMetadataResult[]> => {
      const inventory: Record<string, ListMetadataResult[]> = {};
      for (const typeResult of typeResults) {
        if (typeResult.executionStatus !== 'complete') {
          continue;
        }
        inventory[typeResult.type] = getDeployFromAndTo(typeResult.sourceListItems, typeResult.targetListItems, direction).to;
      }
      return inventory;
    },
    [typeResults],
  );

  let runDisabledReason: string | null = null;
  if (!sourceOrg || !targetOrg) {
    runDisabledReason = 'Choose a source org and a target org first';
  } else if (isSameSalesforceOrg(sourceOrg, targetOrg)) {
    // Also reachable by following the org selected in the header, or by loading a saved comparison
    runDisabledReason = 'Both connections lead to the same Salesforce org, choose another one';
  } else if (progress.running) {
    runDisabledReason = 'A comparison is in progress';
  }
  const canRun = !runDisabledReason;

  const executeComparison = useCallback(
    (run: OrgAlignmentRun = { sourceOrg, targetOrg, options: comparisonOptions, savedKey: activeSavedKey }) => {
      if (!run.sourceOrg || !run.targetOrg || isSameSalesforceOrg(run.sourceOrg, run.targetOrg)) {
        return;
      }
      // A saved comparison only takes the summary of a run of its own scope, not one with options changed since
      const { uniqueId: sourceOrgId } = run.sourceOrg;
      const { uniqueId: targetOrgId } = run.targetOrg;
      const getSavedKeyForSummary = () => {
        // Looked up when the run is done, it can have been updated or deleted since
        const savedComparison = savedComparisonsRef.current.find(({ key }) => key === run.savedKey);
        const scope = getComparisonScope(run.options);
        const isSameComparison =
          savedComparison?.sourceOrgId === sourceOrgId &&
          savedComparison.targetOrgId === targetOrgId &&
          isSameComparisonScope(savedComparison, scope);
        return isSameComparison ? savedComparison.key : null;
      };
      // Retries and refreshes report again later, most of the results are still from when the comparison finished
      let completedAt: Date | null = null;
      saveLastUsedOptions(run.options);
      // Org A follows the globally selected org until it is chosen. The results belong to the org that was
      // compared, so it is pinned here and switching orgs in the header no longer changes it.
      setUserSelectedSourceOrg(run.sourceOrg);

      setSelectedComponentKeys(new Set());
      setStatusFilter('DIFFERENCES');
      setTypeFilter(ALL_TYPES_FILTER);
      setModifiedFilter({ value: ANY_TIME_FILTER, since: null });
      setComponentSearch('');
      setSetupCollapsed(true);

      runComparison({
        sourceOrg: run.sourceOrg,
        targetOrg: run.targetOrg,
        options: run.options,
        skipRequestCache: Boolean(run.skipRequestCache),
        onComplete: (summary, results) => {
          completedAt ??= new Date();
          const savedKey = getSavedKeyForSummary();
          if (savedKey && hasDexieDb()) {
            orgAlignmentDb
              .recordRunSummary(savedKey, { ...summary, incompleteTypes: results.filter(isIncompleteTypeResult).length }, completedAt)
              .then(refreshSavedComparisons)
              .catch(() => undefined);
          }
        },
      });
    },
    [activeSavedKey, comparisonOptions, refreshSavedComparisons, runComparison, sourceOrg, targetOrg],
  );

  /** Comparing the same thing again only makes sense to find out what has changed, so nothing remembered is used for it */
  function handleCompare() {
    executeComparison({
      sourceOrg,
      targetOrg,
      options: comparisonOptions,
      savedKey: activeSavedKey,
      skipRequestCache: hasResults && !settingsChangedSinceRun,
    });
  }

  /** Results can take minutes to come back, so they are not thrown away without asking */
  async function confirmDiscardResults(): Promise<boolean> {
    if (!hasResults) {
      return true;
    }
    return await ConfirmationModalPromise({
      header: 'Discard the results?',
      content: 'The results on screen belong to the orgs that were compared and will be cleared.',
      confirm: 'Discard Results',
    });
  }

  function clearResults() {
    setActiveSavedKey(null);
    setSelectedComponentKeys(new Set());
    resetComparison();
  }

  async function handleSourceOrgChange(org: SalesforceOrgUi) {
    if (org.uniqueId !== sourceOrg?.uniqueId && (await confirmDiscardResults())) {
      setSourceOrg(org);
      clearResults();
    }
  }

  async function handleTargetOrgChange(org: SalesforceOrgUi) {
    if (org.uniqueId !== targetOrg?.uniqueId && (await confirmDiscardResults())) {
      setTargetOrg(org);
      clearResults();
    }
  }

  function handleSwapOrgs() {
    if (progress.running) {
      return;
    }
    const swappedStatus: Partial<Record<OrgAlignmentStatusFilter, OrgAlignmentStatusFilter>> = {
      onlyInSource: 'onlyInTarget',
      onlyInTarget: 'onlyInSource',
    };
    setSourceOrg(targetOrg);
    setTargetOrg(sourceOrg);
    setActiveSavedKey(null);
    if (hasResults) {
      // Swapping changes which org is shown first, not which one the user is about to change
      setDeployDirection((previous) => (previous === 'A_TO_B' ? 'B_TO_A' : 'A_TO_B'));
    }
    setStatusFilter((previous) => swappedStatus[previous] ?? previous);
    swapOrgs();
  }

  async function handleSaveComparison(payload: { key?: string; name: string; description?: string }) {
    if (!sourceOrg || !targetOrg || !hasDexieDb()) {
      return;
    }
    const now = new Date();
    const existing = payload.key ? savedComparisons.find(({ key }) => key === payload.key) : undefined;
    const scope = getComparisonScope(comparisonOptions);
    // A run is only saved with the options that produced it: the results on screen when they are complete and the
    // options have not changed since, otherwise the run already saved when it had the same options
    let lastRun: Pick<OrgAlignmentSavedComparison, 'lastRunAt' | 'lastRunSummary'> = { lastRunAt: null, lastRunSummary: null };
    const hasSameOrgs = existing?.sourceOrgId === sourceOrg.uniqueId && existing?.targetOrgId === targetOrg.uniqueId;
    if (lastCompletedAt && !progress.running && activeRun && isSameComparisonScope(getComparisonScope(activeRun.options), scope)) {
      lastRun = {
        lastRunAt: lastCompletedAt,
        lastRunSummary: { ...summaryCounts, incompleteTypes: failedTypeNames.length },
      };
    } else if (existing && hasSameOrgs && isSameComparisonScope(existing, scope)) {
      lastRun = { lastRunAt: existing.lastRunAt ?? null, lastRunSummary: existing.lastRunSummary ?? null };
    }
    const record: OrgAlignmentSavedComparison = {
      key: existing?.key ?? orgAlignmentDb.generateKey(),
      name: payload.name,
      description: payload.description,
      sourceOrgId: sourceOrg.uniqueId,
      sourceOrgLabel: sourceOrg.label,
      targetOrgId: targetOrg.uniqueId,
      targetOrgLabel: targetOrg.label,
      ...scope,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...lastRun,
    };
    await orgAlignmentDb.save(record);
    setActiveSavedKey(record.key);
    await refreshSavedComparisons();
    setToastMessage(`Saved comparison "${record.name}"`);
  }

  async function handleLoadSavedComparison(comparison: OrgAlignmentSavedComparison, autoRun: boolean) {
    if (!(await confirmDiscardResults())) {
      return;
    }
    const resolvedSource = orgsById[comparison.sourceOrgId] ?? null;
    const resolvedTarget = orgsById[comparison.targetOrgId] ?? null;
    setSourceOrg(resolvedSource);
    setTargetOrg(resolvedTarget);
    const options: OrgAlignmentComparisonOptions = {
      selectionMode: comparison.selectionMode,
      // A saved comparison of common or all types has no list of its own, the current custom list is kept
      customMetadataTypes:
        comparison.selectedMetadataTypes.length > 0 ? comparison.selectedMetadataTypes : comparisonOptions.customMetadataTypes,
      includeManaged: comparison.includeManaged,
    };
    setComparisonOptions(options);
    setActiveSavedKey(comparison.key);
    setSelectedComponentKeys(new Set());
    resetComparison();

    if (autoRun && resolvedSource && resolvedTarget) {
      executeComparison({ sourceOrg: resolvedSource, targetOrg: resolvedTarget, options, savedKey: comparison.key });
    }
  }

  async function handleDeleteSavedComparison(key: string) {
    if (!hasDexieDb()) {
      return;
    }
    await orgAlignmentDb.deleteComparison(key);
    if (activeSavedKey === key) {
      setActiveSavedKey(null);
    }
    await refreshSavedComparisons();
  }

  const handleViewComponentsOfType = useCallback(
    (metadataType: string) => {
      const components = typeResults.find(({ type }) => type === metadataType)?.components ?? [];
      setTypeFilter(metadataType);
      // A type without differences would show an empty list
      setStatusFilter(components.some(isDifference) ? 'DIFFERENCES' : 'ALL');
      setModifiedFilter({ value: ANY_TIME_FILTER, since: null });
      setComponentSearch('');
      tabsRef.current?.changeTab('components');
    },
    [typeResults],
  );

  /** The summary cards double as the status filter */
  function handleStatusCardClick(status: OrgAlignmentStatusFilter) {
    setStatusFilter(status);
    setTypeFilter(ALL_TYPES_FILTER);
    tabsRef.current?.changeTab('components');
  }

  /** Back to the differences, the same as when the results were first shown */
  function handleResetFilters() {
    setStatusFilter('DIFFERENCES');
    setTypeFilter(ALL_TYPES_FILTER);
    setModifiedFilter({ value: ANY_TIME_FILTER, since: null });
    setComponentSearch('');
  }

  const statusFilterItems = useMemo<ListItem[]>(() => {
    const getItem = (id: OrgAlignmentStatusFilter, label: string, count: number): ListItem => ({
      id,
      value: id,
      label: `${label} (${formatNumber(count)})`,
    });
    return [
      getItem('DIFFERENCES', 'All Differences', summaryCounts.different + summaryCounts.onlyInSource + summaryCounts.onlyInTarget),
      ...COMPONENT_STATUSES.map((status) => getItem(status, getStatusLabel(status), summaryCounts[status])),
      getItem('ALL', 'All Components', allComponents.length),
      getItem('SELECTED', 'Selected', selectedComponentKeys.size),
    ];
  }, [allComponents.length, selectedComponentKeys.size, summaryCounts]);

  const componentsMatchingStatus = useMemo(() => {
    switch (statusFilter) {
      case 'ALL':
        return allComponents;
      case 'DIFFERENCES':
        return allComponents.filter(isDifference);
      case 'SELECTED':
        return allComponents.filter(({ key }) => selectedComponentKeys.has(key));
      default:
        return allComponents.filter(({ status }) => status === statusFilter);
    }
    // The selection only matters while it is what is being shown
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allComponents, statusFilter, statusFilter === 'SELECTED' ? selectedComponentKeys : null]);

  const filteredComponents = useMemo(
    () =>
      componentsMatchingStatus.filter(
        (component) =>
          (typeFilter === ALL_TYPES_FILTER || component.type === typeFilter) &&
          (!modifiedFilter.since || isModifiedSince(component, modifiedFilter.since)),
      ),
    [componentsMatchingStatus, modifiedFilter, typeFilter],
  );

  // Counts follow the status filter so the list never offers a type that would show nothing unexpectedly
  const typeFilterItems = useMemo<ListItem[]>(() => {
    const countByType = new Map<string, number>();
    for (const { type } of componentsMatchingStatus) {
      countByType.set(type, (countByType.get(type) ?? 0) + 1);
    }
    return [
      { id: ALL_TYPES_FILTER, value: ALL_TYPES_FILTER, label: `All Types (${formatNumber(componentsMatchingStatus.length)})` },
      ...typeResults
        .filter(({ components }) => components.length > 0)
        .map(({ type, typeLabel }) => ({ id: type, value: type, label: `${typeLabel} (${formatNumber(countByType.get(type) ?? 0)})` })),
    ];
  }, [componentsMatchingStatus, typeResults]);

  const selectedComponents = useMemo(
    () => allComponents.filter((component) => selectedComponentKeys.has(component.key)),
    [allComponents, selectedComponentKeys],
  );

  const selectedDeployableComponents = useMemo(
    () => selectedComponents.filter((component) => isComponentDeployableInDirection(component, deployDirection)),
    [deployDirection, selectedComponents],
  );

  const selectedDeletableComponents = useMemo(
    () => selectedComponents.filter((component) => isComponentDeletableInDirection(component, deployDirection)),
    [deployDirection, selectedComponents],
  );

  // The table reports its rows after it has rendered, until then they can include components that no longer match
  const shownComponents = useMemo(() => {
    if (!visibleComponents) {
      return filteredComponents;
    }
    const filteredComponentsByKey = new Map(filteredComponents.map((component) => [component.key, component]));
    return visibleComponents
      .map(({ key }) => filteredComponentsByKey.get(key))
      .filter((component): component is OrgAlignmentComponentItem => Boolean(component));
  }, [filteredComponents, visibleComponents]);

  // Selected components are deployed whether or not they are shown
  const hiddenSelectedCount = useMemo(() => {
    const shownKeys = new Set(shownComponents.map(({ key }) => key));
    return selectedComponents.filter(({ key }) => !shownKeys.has(key)).length;
  }, [selectedComponents, shownComponents]);

  // Everything selected that exists in each org, whether or not it is different
  const selectedMetadataToDownload = useMemo(() => {
    const getDownload = (direction: OrgAlignmentDeployDirection) => {
      const listMetadataItems = componentsToListMetadataMap(selectedComponents, direction);
      return { listMetadataItems, count: Object.values(listMetadataItems).reduce((total, items) => total + items.length, 0) };
    };
    return { A_TO_B: getDownload('A_TO_B'), B_TO_A: getDownload('B_TO_A') };
  }, [selectedComponents]);

  const selectedViewableComponents = useMemo(
    () => selectedComponents.filter(({ status }) => status !== 'uncomparable'),
    [selectedComponents],
  );

  const viewableKeysRef = useRef<string[]>([]);
  useEffect(() => {
    viewableKeysRef.current = shownComponents.filter(({ status }) => status !== 'uncomparable').map(({ key }) => key);
  }, [shownComponents]);

  const handleViewComponent = useCallback(({ key }: OrgAlignmentComponentItem) => {
    setDiffComponentKeys({ keys: viewableKeysRef.current, showTree: false });
    setActiveDiffKey(key);
  }, []);

  const handleSelectedChange = useCallback(({ key }: OrgAlignmentComponentItem, selected: boolean) => {
    setSelectedComponentKeys((previous) => {
      const next = new Set(previous);
      if (selected) {
        next.add(key);
      } else {
        next.delete(key);
      }
      return next;
    });
  }, []);

  function handleViewSelected() {
    if (selectedViewableComponents.length === 0) {
      return;
    }
    // Same order as the tree in the modal, which groups the components by type
    const componentsToView = orderObjectsBy(selectedViewableComponents, ['typeLabel', 'fullName']);
    setDiffComponentKeys({ keys: componentsToView.map(({ key }) => key), showTree: componentsToView.length > 1 });
    setActiveDiffKey(componentsToView[0].key);
  }

  function handleCloseDiff() {
    setDiffComponentKeys({ keys: [], showTree: false });
    setActiveDiffKey(null);
  }

  function handleOpenDeploySelected() {
    if (!sourceOrg || !targetOrg || selectedDeployableComponents.length === 0) {
      return;
    }
    setDeployModal({ components: selectedDeployableComponents, direction: deployDirection });
  }

  function handleDeploySingleFromDiff(component: OrgAlignmentComponentItem, direction: OrgAlignmentDeployDirection) {
    handleCloseDiff();
    setDeployModal({ components: [component], direction });
  }

  /** Compares what was deployed or deleted again, so that the results do not keep offering it */
  async function handleComponentsChanged(
    changedComponents: OrgAlignmentComponentItem[],
    /** Rejected by Salesforce while others went through, these stay selected so they can be deployed again */
    failedKeys: ReadonlySet<string> = new Set(),
  ) {
    if (changedComponents.length === 0) {
      return;
    }
    const changedKeys = new Set(changedComponents.map(({ key }) => key));
    setSelectedComponentKeys((previous) => new Set(Array.from(previous).filter((key) => !changedKeys.has(key) || failedKeys.has(key))));
    await refreshComponents(getComponentNamesChangedByDeploy(changedComponents, allComponents));
  }

  function handleCloseDeploy(deployedComponents: OrgAlignmentComponentItem[], failedKeys: ReadonlySet<string>) {
    if (deployModal && deployedComponents.length > 0 && failedKeys.size === 0) {
      const { to: deployedToLabel } = getDeployFromAndTo(orgLabels.source, orgLabels.target, deployModal.direction);
      setToastMessage(
        deployedComponents.length === 1
          ? `1 component was deployed to ${deployedToLabel} and is being compared again.`
          : `${formatNumber(deployedComponents.length)} components were deployed to ${deployedToLabel} and are being compared again.`,
      );
    }
    setDeployModal(null);
    handleComponentsChanged(deployedComponents, failedKeys);
  }

  /** Looks at both orgs right before anything is deleted, the comparison can be hours old */
  async function getReasonNotToDelete(): Promise<string | null> {
    if (!deleteModal) {
      return null;
    }
    const { components, org, otherOrg, direction } = deleteModal;
    try {
      const [itemsInOrg, itemsInOtherOrg] = await Promise.all([
        fetchCurrentItems(org, components, folderTypes),
        fetchCurrentItems(otherOrg, components, folderTypes),
      ]);
      const changedComponents = components.filter(
        (component) =>
          itemsInOtherOrg.get(component.key) ||
          hasDeployToItemChanged(component, withDeployToItem(component, itemsInOrg.get(component.key), direction), direction),
      );
      if (changedComponents.length === 0) {
        return null;
      }
      const names = changedComponents.slice(0, 5).map(({ typeLabel, fullName }) => `${typeLabel}: ${fullName}`);
      const omittedCount = changedComponents.length - names.length;
      return `Nothing was deleted. These components have changed in one of the orgs since the comparison: ${names.join(', ')}${omittedCount > 0 ? ` and ${formatNumber(omittedCount)} more` : ''}. Compare the orgs again and review them before you delete anything.`;
    } catch (ex) {
      return `Nothing was deleted. The orgs could not be checked for changes made since the comparison (${getErrorMessage(ex)}). Try again.`;
    }
  }

  function handleOpenDeleteSelected() {
    const { from: otherOrg, to: org } = getDeployFromAndTo(sourceOrg, targetOrg, deployDirection);
    if (!org || !otherOrg || selectedDeletableComponents.length === 0) {
      return;
    }
    deleteResultsRef.current = null;
    setDeleteModal({
      components: selectedDeletableComponents,
      org,
      otherOrg,
      direction: deployDirection,
      metadata: getOverwrittenTargetComponentsMap(selectedDeletableComponents, deployDirection),
    });
  }

  function handleCloseDelete() {
    const deleteResults = deleteResultsRef.current;
    const components = deleteModal?.components ?? [];
    setDeleteModal(null);
    if (deleteResults) {
      handleComponentsChanged(components, getFailedComponentKeys(deleteResults));
    }
  }

  const diffPosition = activeDiffKey ? diffComponentKeys.keys.indexOf(activeDiffKey) : -1;
  const diffNavigation =
    !diffComponentKeys.showTree && diffPosition >= 0 && diffComponentKeys.keys.length > 1
      ? {
          position: diffPosition + 1,
          total: diffComponentKeys.keys.length,
          onPrevious: () => setActiveDiffKey(diffComponentKeys.keys[diffPosition - 1] ?? activeDiffKey),
          onNext: () => setActiveDiffKey(diffComponentKeys.keys[diffPosition + 1] ?? activeDiffKey),
        }
      : null;

  const settingsChangedSinceRun =
    hasResults &&
    !progress.running &&
    !!activeRun &&
    !isSameComparisonScope(getComparisonScope(activeRun.options), getComparisonScope(comparisonOptions));

  const showSetup = !setupCollapsed || (!hasResults && !progress.running);
  const downloadPackageOrg = downloadPackageFrom ? getDeployFromAndTo(sourceOrg, targetOrg, downloadPackageFrom).from : null;
  const downloadPackage = selectedMetadataToDownload[downloadPackageFrom ?? 'A_TO_B'];
  const layoutKey = [
    showSetup,
    progress.running,
    progress.phase,
    Boolean(fatalError),
    resultsFullScreen,
    failedTypeNames.length > 0,
    outdatedComponents.length > 0,
    settingsChangedSinceRun,
  ].join('-');
  const { from: deployFromLabel, to: deployToLabel } = getDeployFromAndTo(orgLabels.source, orgLabels.target, deployDirection);

  let filterDescription: string | null = null;
  const isDefaultView =
    statusFilter === 'DIFFERENCES' && typeFilter === ALL_TYPES_FILTER && !modifiedFilter.since && !componentSearch.trim();
  if (!isDefaultView || shownComponents.length !== filteredComponents.length) {
    filterDescription = `${formatNumber(shownComponents.length)} of ${formatNumber(allComponents.length)} components shown`;
  }

  // Deployed components are compared again afterwards, which would end the comparison in progress
  const runningDisabledReason = progress.running ? 'Wait for the comparison in progress to finish, or cancel it' : null;
  let deployDisabledReason = deployAccess.deniedReason ?? runningDisabledReason ?? undefined;
  if (!deployDisabledReason) {
    if (selectedComponents.length === 0) {
      deployDisabledReason = 'Select the components to deploy';
    } else if (selectedDeletableComponents.length > 0) {
      deployDisabledReason = `The selected components only exist in ${deployToLabel}. Choose ${deployFromLabel} as the org to deploy to instead.`;
    } else {
      deployDisabledReason = `None of the selected components are different or missing in ${deployToLabel}`;
    }
  }

  // The selection starts with what would be compared now, `null` stands for every type that can be compared
  let activeScopeTypes: string[] | null = comparisonOptions.customMetadataTypes;
  if (comparisonOptions.selectionMode === 'common') {
    activeScopeTypes = ORG_ALIGNMENT_COMMON_METADATA_TYPES;
  } else if (comparisonOptions.selectionMode === 'all') {
    activeScopeTypes = null;
  }

  const tabs: UiTabSection[] = [
    {
      id: 'summary',
      title: `By Type (${formatNumber(typeResults.length)})`,
      titleText: 'By Type',
      content: (
        <OrgAlignmentSummaryTable
          typeResults={typeResults}
          incompleteTypes={failedTypeNames}
          isRunning={progress.running}
          layoutKey={layoutKey}
          onViewComponents={handleViewComponentsOfType}
          onRetry={retryTypes}
        />
      ),
    },
    {
      id: 'components',
      title: `Components (${formatNumber(allComponents.length)})`,
      titleText: 'Components',
      content: (
        <OrgAlignmentComponentsTable
          components={filteredComponents}
          orgLabels={orgLabels}
          statusFilterItems={statusFilterItems}
          statusFilter={statusFilter}
          modifiedFilter={modifiedFilter.value}
          typeFilterItems={typeFilterItems}
          typeFilter={typeFilter}
          filterDescription={filterDescription}
          searchTerm={componentSearch}
          selectedKeys={selectedComponentKeys}
          layoutKey={layoutKey}
          onStatusFilterChange={setStatusFilter}
          onTypeFilterChange={setTypeFilter}
          onModifiedFilterChange={(value) =>
            setModifiedFilter({
              value,
              since: value === ANY_TIME_FILTER ? null : new Date(Date.now() - Number(value) * DAY_IN_MILLISECONDS),
            })
          }
          onSearchTermChange={setComponentSearch}
          onResetFilters={handleResetFilters}
          onVisibleComponentsChange={setVisibleComponents}
          onSelectedKeysChange={setSelectedComponentKeys}
          onView={handleViewComponent}
          selectionActions={
            <Fragment>
              <span className="slds-m-right_x-small">
                {formatNumber(selectedComponents.length)} selected
                {hiddenSelectedCount > 0 && ` (${formatNumber(hiddenSelectedCount)} not shown)`}
              </span>
              {selectedComponents.length > 0 && (
                <button type="button" className="slds-button slds-m-right_small" onClick={() => setSelectedComponentKeys(new Set())}>
                  Clear
                </button>
              )}
              <button
                type="button"
                className="slds-button slds-button_neutral slds-m-right_x-small"
                title="View and compare the selected components"
                disabled={selectedViewableComponents.length === 0}
                onClick={handleViewSelected}
              >
                <Icon type="utility" icon="preview" className="slds-button__icon slds-button__icon_left" omitContainer />
                View Selected
              </button>
              <DropDown
                className="slds-m-right_x-small"
                position="left"
                buttonClassName="slds-button slds-button_neutral"
                buttonContent={
                  <span>
                    <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
                    Download Package
                  </span>
                }
                disabled={selectedMetadataToDownload.A_TO_B.count + selectedMetadataToDownload.B_TO_A.count === 0}
                items={[
                  {
                    id: 'A_TO_B',
                    value: `From ${orgLabels.source} (${formatNumber(selectedMetadataToDownload.A_TO_B.count)})`,
                    disabled: selectedMetadataToDownload.A_TO_B.count === 0,
                  },
                  {
                    id: 'B_TO_A',
                    value: `From ${orgLabels.target} (${formatNumber(selectedMetadataToDownload.B_TO_A.count)})`,
                    disabled: selectedMetadataToDownload.B_TO_A.count === 0,
                  },
                ]}
                onSelected={(id) => setDownloadPackageFrom(id as OrgAlignmentDeployDirection)}
              />
            </Fragment>
          }
          deployActions={
            <Fragment>
              <span className="slds-m-right_x-small" aria-hidden>
                Deploy to:
              </span>
              <RadioGroup label="Deploy to" hideLabel isButtonGroup className="slds-m-right_x-small">
                {/* Source on the left and target on the right, the same as everywhere else on the page */}
                <RadioButton
                  name="org-alignment-deploy-direction"
                  label={<ShortOrgLabel label={orgLabels.source} />}
                  value="B_TO_A"
                  checked={deployDirection === 'B_TO_A'}
                  onChange={() => setDeployDirection('B_TO_A')}
                />
                <RadioButton
                  name="org-alignment-deploy-direction"
                  label={<ShortOrgLabel label={orgLabels.target} />}
                  value="A_TO_B"
                  checked={deployDirection === 'A_TO_B'}
                  onChange={() => setDeployDirection('A_TO_B')}
                />
              </RadioGroup>
              {selectedDeletableComponents.length > 0 && (
                <DisabledReasonButton
                  className="slds-button slds-button_text-destructive"
                  tooltipClassName="slds-m-right_x-small"
                  disabled={!deployAccess.allowed || progress.running}
                  disabledReason={deployAccess.deniedReason ?? runningDisabledReason ?? undefined}
                  tooltip={`Delete the selected components that only exist in ${deployToLabel}`}
                  onClick={handleOpenDeleteSelected}
                >
                  <Icon type="utility" icon="delete" className="slds-button__icon slds-button__icon_left" omitContainer />
                  Delete ({formatNumber(selectedDeletableComponents.length)})
                </DisabledReasonButton>
              )}
              <DisabledReasonButton
                className="slds-button slds-button_brand"
                disabled={!deployAccess.allowed || progress.running || selectedDeployableComponents.length === 0}
                disabledReason={deployDisabledReason}
                onClick={handleOpenDeploySelected}
              >
                <Icon type="utility" icon="share" className="slds-button__icon slds-button__icon_left" omitContainer />
                Review &amp; Deploy ({formatNumber(selectedDeployableComponents.length)})
              </DisabledReasonButton>
            </Fragment>
          }
        />
      ),
    },
  ];

  return (
    <Page testId="org-alignment-page">
      <ConfirmPageChange actionInProgress={progress.running} />
      <RequireMetadataApiBanner />

      {toastMessage && (
        <Toast type="success" onClose={() => setToastMessage(null)}>
          {toastMessage}
        </Toast>
      )}

      {typeSelectorModalOpen && sourceOrg && targetOrg && (
        <OrgAlignmentTypeSelectorModal
          sourceOrg={sourceOrg}
          targetOrg={targetOrg}
          initialSelectedTypes={activeScopeTypes}
          onApply={(customMetadataTypes) => {
            setComparisonOptions((previous) => ({ ...previous, selectionMode: 'custom', customMetadataTypes }));
            setTypeSelectorModalOpen(false);
          }}
          onClose={() => setTypeSelectorModalOpen(false)}
        />
      )}

      {savedModalMode && (
        <OrgAlignmentSavedComparisonsModal
          mode={savedModalMode}
          savedComparisons={savedComparisons}
          orgsById={orgsById}
          activeSavedKey={activeSavedKey}
          currentSourceOrg={sourceOrg}
          currentTargetOrg={targetOrg}
          rerunDisabledReason={runningDisabledReason}
          onSave={handleSaveComparison}
          onLoad={handleLoadSavedComparison}
          onDelete={handleDeleteSavedComparison}
          onClose={() => setSavedModalMode(null)}
        />
      )}

      {activeDiffComponent && sourceOrg && targetOrg && (
        <OrgAlignmentDiffModal
          component={activeDiffComponent}
          components={diffTreeComponents ?? undefined}
          onSelectComponent={setActiveDiffKey}
          navigation={diffNavigation}
          isSelected={selectedComponentKeys.has(activeDiffComponent.key)}
          onSelectedChange={handleSelectedChange}
          deployDirection={deployDirection}
          deployDisabledReason={runningDisabledReason}
          sourceOrg={sourceOrg}
          targetOrg={targetOrg}
          onLoadComponentFiles={loadComponentFilesOnDemand}
          onDeploySingle={handleDeploySingleFromDiff}
          onClose={handleCloseDiff}
        />
      )}

      {deployModal && sourceOrg && targetOrg && (
        <OrgAlignmentDeployModal
          sourceOrg={sourceOrg}
          targetOrg={targetOrg}
          direction={deployModal.direction}
          initialSelectedComponents={deployModal.components}
          allComponents={allComponents}
          destinationInventoryByType={getDestinationInventoryByType(deployModal.direction)}
          folderTypes={folderTypes}
          onClose={handleCloseDeploy}
        />
      )}

      {deleteModal && (
        <DeleteMetadataModal
          selectedOrg={deleteModal.org}
          selectedMetadata={deleteModal.metadata}
          initialDeployOptions={DELETE_OPTIONS}
          getReasonNotToDelete={getReasonNotToDelete}
          onDeleted={(results) => (deleteResultsRef.current = results)}
          onClose={handleCloseDelete}
        />
      )}

      {downloadPackageFrom && downloadPackageOrg && (
        <DownloadPackageWithFileSelector
          type="package"
          selectedOrg={downloadPackageOrg}
          modalTagline={`${formatNumber(downloadPackage.count)} ${downloadPackage.count === 1 ? 'component' : 'components'} from ${downloadPackageOrg.label} will be included`}
          listMetadataItems={downloadPackage.listMetadataItems}
          onClose={() => setDownloadPackageFrom(null)}
        />
      )}

      <PageHeader>
        <PageHeaderRow>
          <PageHeaderTitle
            icon={{ type: 'standard', icon: 'asset_relationship' }}
            label="Org Alignment"
            docsPath={APP_ROUTES.ORG_ALIGNMENT.DOCS}
          />
          <PageHeaderActions colType="actions" buttonType="separate">
            <ButtonGroupContainer>
              <button type="button" className="slds-button slds-button_neutral" onClick={() => setSavedModalMode('BROWSE')}>
                <Icon type="utility" icon="favorite" className="slds-button__icon slds-button__icon_left" omitContainer />
                Saved ({formatNumber(savedComparisons.length)})
              </button>
              <button
                type="button"
                className="slds-button slds-button_neutral"
                disabled={!sourceOrg || !targetOrg}
                onClick={() => setSavedModalMode('SAVE')}
              >
                <Icon type="utility" icon="save" className="slds-button__icon slds-button__icon_left" omitContainer />
                {activeSavedKey ? 'Update Saved' : 'Save'}
              </button>
              <OrgAlignmentExportMenu
                sourceOrg={sourceOrg}
                targetOrg={targetOrg}
                typeResults={typeResults}
                generatedAt={lastCompletedAt}
                includeManaged={(activeRun?.options ?? comparisonOptions).includeManaged}
                disabled={!hasResults || progress.running}
              />
            </ButtonGroupContainer>

            {progress.running ? (
              <button type="button" className="slds-button slds-button_neutral" onClick={cancelComparison}>
                <Icon type="utility" icon="close" className="slds-button__icon slds-button__icon_left" omitContainer />
                Cancel
              </button>
            ) : (
              <DisabledReasonButton
                className="slds-button slds-button_brand"
                disabled={!canRun}
                disabledReason={runDisabledReason}
                onClick={handleCompare}
              >
                <Icon type="utility" icon="sync" className="slds-button__icon slds-button__icon_left" omitContainer />
                {hasResults ? 'Compare Again' : 'Compare Orgs'}
              </DisabledReasonButton>
            )}
          </PageHeaderActions>
        </PageHeaderRow>
      </PageHeader>

      <div className="slds-p-around_small">
        <OrgAlignmentSetup
          expanded={showSetup}
          sourceOrg={sourceOrg}
          targetOrg={targetOrg}
          sourceOrgOptions={sourceOrgOptions}
          targetOrgOptions={targetOrgOptions}
          options={comparisonOptions}
          canCompare={canRun}
          sameOrgSelected={Boolean(sourceOrg && targetOrg && isSameSalesforceOrg(sourceOrg, targetOrg))}
          isRunning={progress.running}
          hasResults={hasResults}
          lastCompletedAt={lastCompletedAt}
          onExpandedChange={(expanded) => setSetupCollapsed(!expanded)}
          onSourceOrgChange={handleSourceOrgChange}
          onTargetOrgChange={handleTargetOrgChange}
          onSwapOrgs={handleSwapOrgs}
          onOptionsChange={(changes) => setComparisonOptions((previous) => ({ ...previous, ...changes }))}
          onRefreshAndCompare={() =>
            executeComparison({ sourceOrg, targetOrg, options: comparisonOptions, savedKey: activeSavedKey, skipRequestCache: true })
          }
          onChooseTypes={() => setTypeSelectorModalOpen(true)}
        />

        {fatalError && (
          <ScopedNotification theme="error" className="slds-m-bottom_small">
            Comparison failed: {fatalError}
          </ScopedNotification>
        )}

        <OrgAlignmentProgressBar progress={progress} />

        {failedTypeNames.length > 0 && !progress.running && (
          <ScopedNotification theme="warning" className="slds-m-bottom_small">
            <strong>
              {failedTypeNames.length === 1
                ? '1 metadata type failed or was canceled.'
                : `${formatNumber(failedTypeNames.length)} metadata types failed or were canceled.`}
            </strong>{' '}
            <button type="button" className="slds-button" onClick={() => retryTypes(failedTypeNames)}>
              Retry
            </button>
          </ScopedNotification>
        )}

        {outdatedComponents.length > 0 && !progress.running && (
          <ScopedNotification theme="warning" className="slds-m-bottom_small">
            <strong>
              {outdatedComponents.length === 1
                ? '1 component has changed since the comparison'
                : `${formatNumber(outdatedComponents.length)} components have changed since the comparison`}
            </strong>{' '}
            and could not be compared again yet.{' '}
            <button
              type="button"
              className="slds-button"
              onClick={() => refreshComponents(getComponentNamesChangedByDeploy(outdatedComponents, allComponents))}
            >
              Retry
            </button>
          </ScopedNotification>
        )}

        {settingsChangedSinceRun && (
          <ScopedNotification theme="info" className="slds-m-bottom_small">
            The metadata types or options were changed after this comparison. Compare the orgs again to apply the changes.
          </ScopedNotification>
        )}

        {hasResults && (
          <Fragment>
            <OrgAlignmentStatusCards
              summaryCounts={summaryCounts}
              uncomparableTypesCount={uncomparableTypesCount}
              activeStatus={statusFilter}
              orgLabels={orgLabels}
              onStatusClick={handleStatusCardClick}
            />

            <div
              ref={resultsRef}
              className="slds-box slds-box_small slds-theme_default"
              css={css`
                position: relative;
                ${resultsFullScreen ? 'position: fixed; inset: 0; z-index: 200; border-radius: 0; overflow: auto;' : ''}
              `}
            >
              <div
                css={css`
                  position: absolute;
                  top: 0.5rem;
                  right: 0.75rem;
                  z-index: 1;
                `}
              >
                <Tooltip ariaRole="label" content={resultsFullScreen ? 'Exit full screen' : 'View the results in full screen'}>
                  <button
                    type="button"
                    className="slds-button slds-button_icon slds-button_icon-border-filled"
                    aria-pressed={resultsFullScreen}
                    onClick={() => setResultsFullScreen((previous) => !previous)}
                  >
                    <Icon
                      type="utility"
                      icon={resultsFullScreen ? 'contract_alt' : 'expand_alt'}
                      className="slds-button__icon"
                      omitContainer
                      title={resultsFullScreen ? 'Exit full screen' : 'View the results in full screen'}
                    />
                  </button>
                </Tooltip>
              </div>
              {resultsFullScreen && (
                <p className="slds-m-bottom_x-small">
                  Comparing <strong>{orgLabels.source}</strong> (source) with <strong>{orgLabels.target}</strong> (target)
                </p>
              )}
              <Tabs ref={tabsRef} initialActiveId="summary" tabs={tabs} />
            </div>
          </Fragment>
        )}

        {!hasResults && !progress.running && (
          <div className="slds-box slds-theme_default slds-p-around_large">
            <EmptyState
              headline={allOrgs.length < 2 ? 'Connect a second org to compare' : 'Choose two orgs to compare'}
              subHeading={
                allOrgs.length < 2
                  ? 'Comparing needs two connected Salesforce orgs. Add another one from the org list at the top of the page.'
                  : 'Jetstream finds the metadata that exists in only one org and the metadata that is different between them. Review the differences, then deploy the ones you choose in either direction.'
              }
            />
          </div>
        )}
      </div>
    </Page>
  );
};

export default OrgAlignment;
