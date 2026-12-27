import { css } from '@emotion/react';
import { formatNumber, useGoBackShortcut, usePrimaryActionShortcut } from '@jetstream/shared/ui-utils';
import { pluralizeFromNumber } from '@jetstream/shared/utils';
import type { ListItem, SalesforceOrgUi } from '@jetstream/types';
import {
  AutoFullHeightContainer,
  ColumnWithFilter,
  ComboboxWithItems,
  DataTable,
  EmptyState,
  FileDownloadModal,
  getModifierKey,
  getWrappedTextRowHeight,
  Grid,
  HelpText,
  Icon,
  KeyboardShortcut,
  ProgressIndicator,
  RadioButton,
  RadioGroup,
  ScopedNotification,
  SearchInput,
  SELECT_COLUMN_KEY,
  SelectColumn,
  SelectFormatter,
  setColumnFromType,
  Toolbar,
  ToolbarItemActions,
  ToolbarItemGroup,
  Tooltip,
} from '@jetstream/ui';
import { ConfirmPageChange, fromJetstreamEvents, OrgLabelBadge } from '@jetstream/ui-core';
import {
  applicationCookieState,
  googleDriveAccessState,
  salesforceOrgsOmitSelectedState,
  selectedOrgState,
  useOperationAccess,
} from '@jetstream/ui/app-state';
import { useAtom, useAtomValue } from 'jotai';
import { FunctionComponent, ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';
import { OrgDirection } from './OrgDirection';
import * as fromPermissionComparisonState from './permission-comparison.state';
import { PermissionChangeText } from './PermissionChangeText';
import { PermissionComparisonApplyModal } from './PermissionComparisonApplyModal';
import { PermissionComparisonSummaryTable } from './PermissionComparisonSummaryTable';
import { useOwnAccessParentIds } from './useOwnAccessParentIds';
import { usePermissionComparison } from './usePermissionComparison';
import { getApplyReportSummary } from './utils/apply-report-summary';
import type { PermissionSnapshotProgress } from './utils/load-permission-snapshot';
import {
  getApplyReportExport,
  getParentTypeLabel,
  getPermissionDifferencesExport,
  NOT_COMPARED_DESCRIPTION,
  PERMISSION_DIFFERENCE_ITEM_LABELS,
  WorkbookData,
} from './utils/permission-comparison-export';
import {
  hasCategoryLimitedByObject,
  isSuccessfulOutcome,
  PERMISSION_DIFFERENCE_CATEGORIES,
  PERMISSION_DIFFERENCE_CATEGORY_LABELS,
  PERMISSION_DIFFERENCE_CATEGORY_SHORT_LABELS,
  PermissionApplyReport,
  PermissionDifference,
  PermissionDifferenceCategory,
  PermissionDifferencesByCategory,
  PermissionSetMatch,
  SETUP_ENTITY_TYPE_LABELS,
} from './utils/permission-comparison-types';
import { getComparedParentLabel } from './utils/permission-row-labels';
import { getDifferenceSummaries, getUnchangedRows } from './utils/review-permission-changes';

const HEIGHT_BUFFER = 170;

/** Share of the queries that are finished, as a whole percent */
function getLoadingPercent(progressByOrg: (PermissionSnapshotProgress | null)[]): number {
  const totalSteps = progressByOrg.reduce((total, progress) => total + (progress?.totalSteps || 0), 0);
  const completedSteps = progressByOrg.reduce((total, progress) => total + (progress?.completedSteps || 0), 0);
  // An org that has not reported yet has an unknown number of steps, so nothing is claimed until all have
  if (!totalSteps || progressByOrg.some((progress) => !progress)) {
    return 0;
  }
  return Math.floor((completedSteps / totalSteps) * 100);
}

/** e.g. `4 profiles`, `25 permission sets`, `all objects` and `4 of 5 permission types` */
function getComparisonScope(
  matches: PermissionSetMatch[],
  sobjectCount: number,
  categories: readonly PermissionDifferenceCategory[],
): string[] {
  const profileCount = matches.filter(({ type }) => type === 'Profile').length;
  const permissionSetCount = matches.length - profileCount;
  const parts: string[] = [];
  if (profileCount) {
    parts.push(`${formatNumber(profileCount)} ${pluralizeFromNumber('profile', profileCount)}`);
  }
  if (permissionSetCount) {
    parts.push(`${formatNumber(permissionSetCount)} permission ${pluralizeFromNumber('set', permissionSetCount)}`);
  }
  if (hasCategoryLimitedByObject(categories)) {
    parts.push(sobjectCount ? `${formatNumber(sobjectCount)} ${pluralizeFromNumber('object', sobjectCount)}` : 'all objects');
  }
  const categoryCount = PERMISSION_DIFFERENCE_CATEGORIES.length;
  parts.push(categories.length === categoryCount ? 'all permission types' : `${categories.length} of ${categoryCount} permission types`);
  return parts;
}

const ComparisonSummaryItem: FunctionComponent<{ label: string; children: ReactNode }> = ({ label, children }) => (
  <div
    css={css`
      min-width: 0;
    `}
  >
    <dt className="slds-text-title slds-text-color_weak">{label}</dt>
    <dd className="slds-grid slds-grid_vertical-align-center">{children}</dd>
  </div>
);

const NO_MATCHES: PermissionSetMatch[] = [];
const NO_SOBJECTS: string[] = [];
const NO_CATEGORIES: PermissionDifferenceCategory[] = [];

type ResultsView = 'summary' | PermissionDifferenceCategory;

/** Narrows the rows of every permission type */
type RowFilter = 'all' | 'applicable' | 'grant' | 'revoke' | 'blocked' | 'failed';

const ROW_FILTER_ITEMS: ListItem[] = [
  { id: 'all', value: 'all', label: 'All differences' },
  { id: 'applicable', value: 'applicable', label: 'Can be applied' },
  { id: 'grant', value: 'grant', label: 'Only grants access' },
  { id: 'revoke', value: 'revoke', label: 'Includes revoked access' },
  { id: 'blocked', value: 'blocked', label: 'Cannot be applied' },
];
const FAILED_ROW_FILTER_ITEM: ListItem = { id: 'failed', value: 'failed', label: 'Not applied in the last run' };

const ALL_PARENTS_ITEM: ListItem = { id: 'all', value: 'all', label: 'All profiles and permission sets' };

type SelectedRowsByCategory = Record<PermissionDifferenceCategory, Set<string>>;

/** A difference plus what the grid needs to show about it */
type PermissionDifferenceRow = PermissionDifference & {
  parentTypeLabel: string;
  /** Names the target too when the label is not the same there */
  comparedParentLabel: string;
  /** Why the row cannot be applied, or why the last attempt to apply it failed */
  status: string;
  statusType: 'blocked' | 'failed' | 'note' | null;
  /** What `itemName` refers to, only for categories that mix more than one kind of thing */
  itemTypeLabel: string;
};

function isRowInFilter({ blockedReason, direction, statusType }: PermissionDifferenceRow, rowFilter: RowFilter): boolean {
  switch (rowFilter) {
    case 'all':
      return true;
    case 'applicable':
      return !blockedReason;
    case 'grant':
      return !blockedReason && direction === 'grant';
    case 'revoke':
      return !blockedReason && direction !== 'grant';
    case 'blocked':
      return !!blockedReason;
    case 'failed':
      return statusType === 'failed';
  }
}

function getEmptyCategoryDescription(hasRows: boolean, isIncomplete: boolean): string {
  if (hasRows) {
    return 'None match the filters.';
  }
  return isIncomplete
    ? 'No differences were found in what could be compared. What was left out is listed above.'
    : 'Choose another permission type to review its differences.';
}

function getEmptySelection(): SelectedRowsByCategory {
  return { object: new Set(), field: new Set(), tab: new Set(), setup: new Set(), system: new Set() };
}

function getSelectionFromRows(rows: PermissionDifference[]): SelectedRowsByCategory {
  const selection = getEmptySelection();
  rows.forEach(({ category, id }) => selection[category].add(id));
  return selection;
}

const NOTES_COLUMN_WIDTH = 340;
const CHANGE_COLUMN_WIDTH = 240;

function getRowKey({ id }: PermissionDifferenceRow): string {
  return id;
}

function isDifferenceRowSelectable(row: PermissionDifferenceRow): boolean {
  return !row.blockedReason;
}

function renderTruncatedCell({ value }: { value: unknown }) {
  const text = value == null ? '' : String(value);
  return (
    <div className="slds-truncate" title={text || undefined}>
      {text}
    </div>
  );
}

function renderNotesCell({ row }: { row: PermissionDifferenceRow }) {
  if (!row.status) {
    return null;
  }
  return (
    <div
      title={row.status}
      css={css`
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        line-height: normal;
        overflow: hidden;
      `}
    >
      {row.status}
    </div>
  );
}

function getDifferenceRowHeight({
  row,
  columnWidths,
}: {
  type: 'ROW' | 'GROUP';
  row: PermissionDifferenceRow;
  columnWidths: Record<string, number>;
}): number {
  return Math.max(
    getWrappedTextRowHeight(row.status, columnWidths.status ?? NOTES_COLUMN_WIDTH),
    getWrappedTextRowHeight(row.changeDisplay, columnWidths.changeDisplay ?? CHANGE_COLUMN_WIDTH),
  );
}

const LOCKABLE_SELECT_COLUMN: ColumnWithFilter<PermissionDifferenceRow> = {
  ...SelectColumn,
  key: SELECT_COLUMN_KEY,
  resizable: false,
  renderCell: (args) => {
    const { blockedReason } = args.row;
    if (blockedReason) {
      return (
        <span className="jgrid-cell-select slds-grid slds-grid_align-center slds-grid_vertical-align-center h-100 w-100">
          <Tooltip content={`Cannot be applied: ${blockedReason}`}>
            <Icon
              type="utility"
              icon="lock"
              className="slds-icon slds-icon-text-default slds-icon_xx-small"
              omitContainer
              description="Cannot be applied"
            />
          </Tooltip>
        </span>
      );
    }
    return <SelectFormatter {...args} />;
  },
};

const NOTES_COLUMN: ColumnWithFilter<PermissionDifferenceRow> = {
  ...setColumnFromType('status', 'text'),
  name: 'Notes',
  key: 'status',
  width: NOTES_COLUMN_WIDTH,
  renderCell: renderNotesCell,
  cellClass: ({ statusType }) => (statusType === 'failed' ? 'slds-text-color_error' : statusType ? 'slds-text-color_weak' : null),
};

function getColumns(
  category: PermissionDifferenceCategory,
  sourceOrg: SalesforceOrgUi,
  targetOrg: SalesforceOrgUi,
  { canApply, notesFirst }: { canApply: boolean; notesFirst: boolean },
): ColumnWithFilter<PermissionDifferenceRow>[] {
  const columns: ColumnWithFilter<PermissionDifferenceRow>[] = [
    // Selecting rows is only good for applying them
    ...(canApply ? [LOCKABLE_SELECT_COLUMN] : []),
    {
      ...setColumnFromType('comparedParentLabel', 'text'),
      name: 'Profile / Permission Set',
      key: 'comparedParentLabel',
      width: 210,
      renderCell: renderTruncatedCell,
    },
  ];
  if (category === 'field') {
    columns.push({
      ...setColumnFromType('sobject', 'text'),
      name: 'Object',
      key: 'sobject',
      width: 170,
      renderCell: renderTruncatedCell,
    });
  }
  if (category === 'setup') {
    columns.push({ ...setColumnFromType('itemTypeLabel', 'text'), name: 'Access To', key: 'itemTypeLabel', width: 150 });
  }
  columns.push(
    {
      ...setColumnFromType('itemLabel', 'text'),
      name: PERMISSION_DIFFERENCE_ITEM_LABELS[category],
      key: 'itemLabel',
      width: category === 'system' ? 280 : 200,
      renderCell: renderTruncatedCell,
    },
    ...(notesFirst ? [NOTES_COLUMN] : []),
    {
      ...setColumnFromType('changeDisplay', 'text'),
      name: 'Change to Target',
      key: 'changeDisplay',
      width: CHANGE_COLUMN_WIDTH,
      renderCell: ({ row }) => <PermissionChangeText changeDisplay={row.changeDisplay} direction={row.direction} />,
    },
    {
      ...setColumnFromType('sourceDisplay', 'text'),
      name: `Source: ${sourceOrg.label}`,
      key: 'sourceDisplay',
      width: 190,
      renderCell: renderTruncatedCell,
    },
    {
      ...setColumnFromType('targetDisplay', 'text'),
      name: `Target: ${targetOrg.label}`,
      key: 'targetDisplay',
      width: 190,
      renderCell: renderTruncatedCell,
    },
    ...(notesFirst ? [] : [NOTES_COLUMN]),
  );
  // The object and field columns already hold the api names of a field
  if (category !== 'field') {
    columns.push({
      ...setColumnFromType('itemName', 'text'),
      name: 'API Name',
      key: 'itemName',
      width: 240,
      renderCell: renderTruncatedCell,
    });
  }
  columns.push(
    { ...setColumnFromType('parentTypeLabel', 'text'), name: 'Type', key: 'parentTypeLabel', width: 140 },
    {
      ...setColumnFromType('parentName', 'text'),
      name: 'Profile / Permission Set API Name',
      key: 'parentName',
      width: 260,
      renderCell: renderTruncatedCell,
    },
  );
  return columns;
}

export const PermissionComparisonResults: FunctionComponent = () => {
  const navigate = useNavigate();
  const sourceOrg = useAtomValue(selectedOrgState);
  const otherOrgs = useAtomValue(salesforceOrgsOmitSelectedState);
  const storedRequest = useAtomValue(fromPermissionComparisonState.comparisonRequestState);
  // The matches hold record ids from one exact pair of orgs, so a request made for a different source org is ignored
  const request = storedRequest?.sourceOrgId === sourceOrg.uniqueId ? storedRequest : null;
  const targetOrgId = request?.targetOrgId || null;
  const matches = request?.matches || NO_MATCHES;
  const sobjects = request?.sobjects || NO_SOBJECTS;
  const { google_apiKey, google_appId, google_clientId } = useAtomValue(applicationCookieState);
  const { hasGoogleDriveAccess, googleShowUpgradeToPro } = useAtomValue(googleDriveAccessState);
  const deployAccess = useOperationAccess('metadata.deploy');

  const targetOrg = useMemo(() => otherOrgs.find(({ uniqueId }) => uniqueId === targetOrgId) || null, [otherOrgs, targetOrgId]);

  const categories = request?.categories || NO_CATEGORIES;
  const sobjectDescribes = useAtomValue(fromPermissionComparisonState.sobjectsState);
  const objectLabels = useMemo(() => new Map((sobjectDescribes || []).map(({ name, label }) => [name, label])), [sobjectDescribes]);

  const {
    loading,
    sourceProgress,
    targetProgress,
    isTargetOnly,
    errorMessage,
    differences,
    warnings,
    coverage,
    sourceReadAt,
    targetReadAt,
    compare,
  } = usePermissionComparison({ sourceOrg, targetOrg, matches, sobjects, categories, objectLabels });
  // Read ahead of the review, so the warning based on it is there before anything can be confirmed
  const ownAccess = useOwnAccessParentIds(deployAccess.allowed ? targetOrg : null);

  const loadingPercent = getLoadingPercent(isTargetOnly ? [targetProgress] : [sourceProgress, targetProgress]);
  const isLargeComparison = !!sourceProgress?.isLarge || !!targetProgress?.isLarge;
  const comparisonScope = useMemo(() => getComparisonScope(matches, sobjects.length, categories), [matches, sobjects.length, categories]);

  /** What the user picked to look at, null until they pick something */
  const [chosenView, setChosenView] = useState<ResultsView | null>(null);
  const [parentKey, setParentKey] = useState(ALL_PARENTS_ITEM.id);
  const [rowFilter, setRowFilter] = useState<RowFilter>('all');
  const [quickFilter, setQuickFilter] = useState<string | null>(null);
  /** Changing it remounts the grid, which is the only way to clear the filters on its columns */
  const [gridVersion, setGridVersion] = useState(0);
  const [selectedRowsByCategory, setSelectedRowsByCategory] = useState<SelectedRowsByCategory>(getEmptySelection);
  /** Chosen rows a refresh has not been able to select again yet, kept so they survive one that fails */
  const rowsToReselect = useRef<PermissionDifference[]>([]);
  const [deselectedCount, setDeselectedCount] = useState(0);
  const [lastApply, setLastApply] = useAtom(fromPermissionComparisonState.lastApplyState);
  const lastApplyReport = lastApply?.sourceOrgId === sourceOrg.uniqueId && lastApply.targetOrgId === targetOrgId ? lastApply.report : null;
  /** The report whose failures are shown on the rows. The download outlives it, a new comparison makes the errors out of date. */
  const [applyReport, setApplyReport] = useState<PermissionApplyReport | null>(null);
  const [applyBannerVisible, setApplyBannerVisible] = useState(false);
  const [applyModalOpen, setApplyModalOpen] = useState(false);
  const [download, setDownload] = useState<{ type: 'differences' | 'results'; workbook: WorkbookData } | null>(null);
  /** Rows of the current permission type that pass every filter, including the ones on the grid's own columns */
  const [visibleRowIds, setVisibleRowIds] = useState<ReadonlySet<string> | null>(null);

  const applyErrors = useMemo(() => {
    const errors = new Map<string, string>();
    applyReport?.results.forEach(({ rowId, outcome, message }) => {
      // Skipped rows were never tried, they are simply still selected
      if (!isSuccessfulOutcome(outcome) && outcome !== 'skipped') {
        errors.set(rowId, `${outcome === 'unknown' ? 'Not confirmed' : 'Not applied'}: ${message || 'Unknown error'}`);
      }
    });
    return errors;
  }, [applyReport]);

  const rowsByCategory = useMemo(() => {
    const output: Record<PermissionDifferenceCategory, PermissionDifferenceRow[]> = {
      object: [],
      field: [],
      tab: [],
      setup: [],
      system: [],
    };
    if (!differences) {
      return output;
    }
    PERMISSION_DIFFERENCE_CATEGORIES.forEach((differenceCategory) => {
      output[differenceCategory] = differences[differenceCategory].map((row): PermissionDifferenceRow => {
        const applyError = applyErrors.get(row.id);
        let status = '';
        let statusType: PermissionDifferenceRow['statusType'] = null;
        if (row.blockedReason) {
          status = row.blockedReason;
          statusType = 'blocked';
        } else if (applyError) {
          status = applyError;
          statusType = 'failed';
        } else if (row.note) {
          status = row.note;
          statusType = 'note';
        }
        return {
          ...row,
          parentTypeLabel: getParentTypeLabel(row),
          comparedParentLabel: getComparedParentLabel(row),
          itemTypeLabel: row.category === 'setup' ? SETUP_ENTITY_TYPE_LABELS[row.entityType] : '',
          status,
          statusType,
        };
      });
    });
    return output;
  }, [differences, applyErrors]);

  const filteredRowsByCategory = useMemo(() => {
    const output = { ...rowsByCategory };
    PERMISSION_DIFFERENCE_CATEGORIES.forEach((differenceCategory) => {
      output[differenceCategory] = rowsByCategory[differenceCategory].filter(
        (row) => (parentKey === ALL_PARENTS_ITEM.id || row.matchKey === parentKey) && isRowInFilter(row, rowFilter),
      );
    });
    return output;
  }, [rowsByCategory, parentKey, rowFilter]);

  // Until something is picked, open on the overview, or for a single one on the first type that has differences
  const view: ResultsView =
    chosenView ||
    (matches.length > 1 ? 'summary' : categories.find((differenceCategory) => rowsByCategory[differenceCategory].length > 0)) ||
    'summary';
  const category = view === 'summary' ? null : view;

  // The reason is what these rows are listed for
  const notesFirst = rowFilter === 'blocked' || rowFilter === 'failed';
  const columns = useMemo(
    () => (targetOrg && category ? getColumns(category, sourceOrg, targetOrg, { canApply: deployAccess.allowed, notesFirst }) : []),
    [category, sourceOrg, targetOrg, deployAccess.allowed, notesFirst],
  );

  const summaries = useMemo(() => (differences ? getDifferenceSummaries(matches, differences) : []), [matches, differences]);

  const parentItems = useMemo(
    (): ListItem[] => [
      ALL_PARENTS_ITEM,
      ...matches.map(({ key, label, type }) => ({
        id: key,
        value: key,
        label,
        secondaryLabel: getParentTypeLabel({ parentType: type }),
      })),
    ],
    [matches],
  );

  const { selectedRows, selectedCountByCategory } = useMemo(() => {
    const counts: Record<PermissionDifferenceCategory, number> = { object: 0, field: 0, tab: 0, setup: 0, system: 0 };
    const rows = PERMISSION_DIFFERENCE_CATEGORIES.flatMap((differenceCategory) => {
      const matched = rowsByCategory[differenceCategory].filter(
        ({ id, blockedReason }) => !blockedReason && selectedRowsByCategory[differenceCategory].has(id),
      );
      counts[differenceCategory] = matched.length;
      return matched;
    });
    return { selectedRows: rows, selectedCountByCategory: counts };
  }, [rowsByCategory, selectedRowsByCategory]);

  const hiddenSelectedRowIds = useMemo(
    () =>
      new Set(
        selectedRows
          .filter(
            (row) =>
              (parentKey !== ALL_PARENTS_ITEM.id && row.matchKey !== parentKey) ||
              !isRowInFilter(row, rowFilter) ||
              (row.category === category && !!visibleRowIds && !visibleRowIds.has(row.id)),
          )
          .map(({ id }) => id),
      ),
    [selectedRows, parentKey, rowFilter, category, visibleRowIds],
  );

  /** What "Select All" acts on: every permission type, limited by the filters that apply to all of them */
  const selectableRows = useMemo(
    () =>
      PERMISSION_DIFFERENCE_CATEGORIES.flatMap((differenceCategory) =>
        filteredRowsByCategory[differenceCategory].filter(({ blockedReason }) => !blockedReason),
      ),
    [filteredRowsByCategory],
  );

  const totalDifferences = PERMISSION_DIFFERENCE_CATEGORIES.reduce((total, key) => total + rowsByCategory[key].length, 0);

  const handleSelectedRowsChange = useCallback(
    (selectedRowIds: Set<string>) => {
      if (!category) {
        return;
      }
      // The grid only knows the rows it was given, selections hidden by the filters above it are carried over
      const listedRowIds = new Set(filteredRowsByCategory[category].map(({ id }) => id));
      setSelectedRowsByCategory((prevSelection) => ({
        ...prevSelection,
        [category]: new Set([...Array.from(prevSelection[category]).filter((id) => !listedRowIds.has(id)), ...selectedRowIds]),
      }));
    },
    [category, filteredRowsByCategory],
  );

  const handleSortedAndFilteredRowsChange = useCallback((rows: readonly PermissionDifferenceRow[]) => {
    setVisibleRowIds(new Set(rows.map(({ id }) => id)));
  }, []);

  const handleReviewParent = useCallback(
    (matchKey: string) => {
      setParentKey(matchKey);
      setRowFilter('all');
      setQuickFilter(null);
      setVisibleRowIds(null);
      setChosenView(
        PERMISSION_DIFFERENCE_CATEGORIES.find((differenceCategory) =>
          rowsByCategory[differenceCategory].some((row) => row.matchKey === matchKey),
        ) || 'summary',
      );
    },
    [rowsByCategory],
  );

  function handleClearSelection() {
    setSelectedRowsByCategory(getEmptySelection());
  }

  /** Adds to the selection, so profiles and permission sets can be gone through one after the other */
  function handleSelectRows(rows: PermissionDifference[]) {
    setSelectedRowsByCategory((prevSelection) => {
      const nextSelection = { ...prevSelection };
      PERMISSION_DIFFERENCE_CATEGORIES.forEach((differenceCategory) => {
        const rowIds = rows.filter((row) => row.category === differenceCategory).map(({ id }) => id);
        nextSelection[differenceCategory] = new Set([...prevSelection[differenceCategory], ...rowIds]);
      });
      return nextSelection;
    });
  }

  function handleViewChange(nextView: ResultsView) {
    // The summary lists everything and has nothing to show or clear these filters with, so they must not stay active there
    if (nextView === 'summary') {
      setParentKey(ALL_PARENTS_ITEM.id);
      setRowFilter('all');
    }
    // It filters profiles and permission sets on the summary, and differences everywhere else
    if (nextView === 'summary' || view === 'summary') {
      setQuickFilter(null);
    }
    setChosenView(nextView);
    setVisibleRowIds(null);
  }

  function handleClearFilters() {
    setParentKey(ALL_PARENTS_ITEM.id);
    setRowFilter('all');
    setQuickFilter(null);
    setVisibleRowIds(null);
    setGridVersion((version) => version + 1);
  }

  /** Compares again and selects `rowsToKeep` afterwards, except for the ones that would not make the same change anymore */
  async function refreshAndReselect(rowsToKeep: PermissionDifference[], options?: { targetOnly?: boolean }) {
    rowsToReselect.current = rowsToKeep;
    setSelectedRowsByCategory(getEmptySelection());
    setVisibleRowIds(null);
    setDeselectedCount(0);
    const refreshedDifferences = await compare(options);
    if (!refreshedDifferences) {
      return null;
    }
    const unchangedRows = getUnchangedRows(rowsToKeep, refreshedDifferences);
    rowsToReselect.current = [];
    setSelectedRowsByCategory(getSelectionFromRows(unchangedRows));
    setDeselectedCount(rowsToKeep.length - unchangedRows.length);
    return { refreshedDifferences, unchangedRows };
  }

  function handleTryAgain() {
    // Without differences the last run failed, and what was selected before it is still waiting to be selected again
    refreshAndReselect(differences ? selectedRows : rowsToReselect.current);
  }

  function handleRefresh() {
    // Errors describe an attempt against what the orgs had before
    setApplyReport(null);
    setApplyBannerVisible(false);
    setRowFilter((currentFilter) => (currentFilter === 'failed' ? 'all' : currentFilter));
    handleTryAgain();
  }

  /** Where to continue after changes were applied, decided on what is left instead of on what was sent */
  function showRemainingWork(
    report: PermissionApplyReport,
    refreshedDifferences: PermissionDifferencesByCategory,
    unchangedRows: PermissionDifference[],
  ) {
    const isFailedRow = ({ id, blockedReason }: PermissionDifference) => {
      const outcome = report.results.get(id)?.outcome;
      return !blockedReason && !!outcome && outcome !== 'skipped' && !isSuccessfulOutcome(outcome);
    };
    const failedCategory = PERMISSION_DIFFERENCE_CATEGORIES.find((rowCategory) => refreshedDifferences[rowCategory].some(isFailedRow));
    if (failedCategory) {
      setRowFilter('failed');
    }
    setChosenView(failedCategory || unchangedRows[0]?.category || null);
  }

  async function handleApplyModalClose(report?: PermissionApplyReport) {
    setApplyModalOpen(false);
    if (!report || !targetOrgId) {
      return;
    }
    setLastApply({ sourceOrgId: sourceOrg.uniqueId, targetOrgId, report });
    setApplyReport(report);
    setApplyBannerVisible(true);
    handleClearFilters();
    const skippedRows = report.rows.filter(({ id }) => report.results.get(id)?.outcome === 'skipped');
    // Target record ids are stale once anything was written, so the target is always read again
    const refreshed = await refreshAndReselect(skippedRows, { targetOnly: true });
    if (refreshed) {
      showRemainingWork(report, refreshed.refreshedDifferences, refreshed.unchangedRows);
    }
  }

  function handleDownloadResults(report: PermissionApplyReport) {
    if (targetOrg) {
      setDownload({ type: 'results', workbook: getApplyReportExport(report, sourceOrg, targetOrg) });
    }
  }

  function handleExport() {
    if (!differences || !targetOrg || !request) {
      return;
    }
    setDownload({
      type: 'differences',
      workbook: getPermissionDifferencesExport({
        sourceOrg,
        targetOrg,
        sourceReadAt,
        targetReadAt,
        matches,
        sobjects,
        categories,
        coverage,
        differences,
        unmatched: request.unmatched,
        warnings,
        applyErrors,
      }),
    });
  }

  const applyDisabled = loading || !deployAccess.allowed || selectedRows.length === 0;

  function handleOpenApplyModal() {
    setApplyModalOpen(true);
  }

  usePrimaryActionShortcut(handleOpenApplyModal, { disabled: applyDisabled || applyModalOpen });
  useGoBackShortcut(() => navigate('..'), { disabled: applyModalOpen || !!download });

  if (!targetOrg || !matches.length) {
    return <Navigate to=".." replace />;
  }

  const activeRows = category ? filteredRowsByCategory[category] : [];
  const categoryRowCount = category ? rowsByCategory[category].length : 0;
  const visibleRowCount = visibleRowIds && activeRows.length ? visibleRowIds.size : activeRows.length;
  const hasFilter = parentKey !== ALL_PARENTS_ITEM.id || rowFilter !== 'all' || !!quickFilter || visibleRowCount !== categoryRowCount;
  const hasPageFilter = parentKey !== ALL_PARENTS_ITEM.id || rowFilter !== 'all';
  const applySummary = applyReport && applyBannerVisible ? getApplyReportSummary(applyReport, targetOrg.label) : null;
  const incompleteCategories = categories.filter((item) => (coverage.get(item) || 'complete') !== 'complete');
  const isNothingCompared = categories.every((item) => coverage.get(item) === 'none');
  const selectedTypesLabel = categories
    .filter((item) => selectedCountByCategory[item] > 0)
    .map((item) => `${PERMISSION_DIFFERENCE_CATEGORY_SHORT_LABELS[item]} ${formatNumber(selectedCountByCategory[item])}`)
    .join(', ');
  const chosenParentLabel = matches.find(({ key }) => key === parentKey)?.label;
  const selectAllDescription = [
    `Selects every difference that can be applied${chosenParentLabel ? ` for ${chosenParentLabel}` : ''}, in all of the permission types.`,
    rowFilter === 'all' ? null : 'Only rows in the list you chose to show are selected.',
    'The search box and column filters are not used. To select only what they leave, use the checkbox in the table header.',
  ]
    .filter(Boolean)
    .join(' ');
  const profileCount = matches.filter(({ type }) => type === 'Profile').length;
  const isSameReadTime = sourceReadAt?.getTime() === targetReadAt?.getTime();
  const bannerKey = `${warnings.length}-${!!applySummary}-${!!lastApplyReport}-${deselectedCount > 0}-${view}`;

  return (
    <div>
      {/* Leaving while the apply modal is open could abandon changes that are part way through */}
      <ConfirmPageChange actionInProgress={applyModalOpen} />
      {applyModalOpen && differences && (
        <PermissionComparisonApplyModal
          sourceOrg={sourceOrg}
          targetOrg={targetOrg}
          rows={selectedRows}
          differences={differences}
          objectPermissionsCompared={categories.includes('object')}
          hiddenRowIds={hiddenSelectedRowIds}
          ownAccess={ownAccess}
          hide={!!download}
          onDownloadResults={handleDownloadResults}
          onClose={handleApplyModalClose}
        />
      )}
      {download && (
        <FileDownloadModal
          org={sourceOrg}
          googleIntegrationEnabled={hasGoogleDriveAccess}
          googleShowUpgradeToPro={googleShowUpgradeToPro}
          google_apiKey={google_apiKey}
          google_appId={google_appId}
          google_clientId={google_clientId}
          modalHeader={download.type === 'results' ? 'Download Results' : 'Export Permission Differences'}
          modalTagline={<OrgDirection sourceOrg={sourceOrg} targetOrg={targetOrg} description="compared with" />}
          data={download.workbook.data}
          header={download.workbook.header}
          fileNameParts={['permission', download.type]}
          allowedTypes={['xlsx']}
          onModalClose={() => setDownload(null)}
          emitUploadToGoogleEvent={fromJetstreamEvents.emit}
        />
      )}
      <Toolbar>
        <ToolbarItemGroup>
          <Tooltip
            openDelay={500}
            content={
              <div className="slds-p-bottom_small">
                {selectedRows.length > 0 && <p className="slds-m-bottom_x-small">The selected differences are cleared when you go back</p>}
                <KeyboardShortcut inverse keys={[getModifierKey(), 'shift', 'enter']} />
              </div>
            }
          >
            <Link className="slds-button slds-button_brand" to="..">
              <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
              Go Back
            </Link>
          </Tooltip>
        </ToolbarItemGroup>
        <ToolbarItemActions>
          <button
            className="slds-button slds-button_neutral collapsible-button collapsible-button-xs"
            onClick={handleRefresh}
            disabled={loading}
            title="Read both orgs again"
          >
            <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" />
            <span>Refresh Comparison</span>
          </button>
          <button
            className="slds-button slds-button_neutral collapsible-button collapsible-button-xs"
            onClick={handleExport}
            disabled={loading || !differences}
            title="Export every difference, whatever is selected or filtered"
          >
            <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" />
            <span>Export</span>
          </button>
          <Tooltip
            openDelay={500}
            content={
              deployAccess.deniedReason ??
              (selectedRows.length ? (
                <div className="slds-p-bottom_small">
                  <KeyboardShortcut inverse keys={[getModifierKey(), 'enter']} />
                </div>
              ) : (
                'Select the differences you want to apply to the target org'
              ))
            }
          >
            <button className="slds-button slds-button_brand" onClick={handleOpenApplyModal} disabled={applyDisabled}>
              Review {selectedRows.length ? `${formatNumber(selectedRows.length)} ` : ''}
              {pluralizeFromNumber('Change', selectedRows.length)}
            </button>
          </Tooltip>
        </ToolbarItemActions>
      </Toolbar>
      <AutoFullHeightContainer
        baseCss={css`
          background-color: var(--slds-g-color-surface-container-1, #ffffff);
        `}
        bottomBuffer={10}
        className="slds-scrollable_none"
        bufferIfNotRendered={HEIGHT_BUFFER}
      >
        <dl
          className="slds-p-horizontal_small slds-p-vertical_x-small slds-border_bottom"
          css={css`
            display: flex;
            flex-wrap: wrap;
            gap: 0.5rem 2.5rem;
            margin: 0;
            dd {
              margin: 0;
            }
          `}
        >
          <ComparisonSummaryItem label="Source">
            <OrgLabelBadge org={sourceOrg} className="slds-m-left_none" />
          </ComparisonSummaryItem>
          <ComparisonSummaryItem label="Target">
            <OrgLabelBadge org={targetOrg} className="slds-m-left_none" />
          </ComparisonSummaryItem>
          {profileCount > 0 && <ComparisonSummaryItem label="Profiles">{formatNumber(profileCount)}</ComparisonSummaryItem>}
          {matches.length > profileCount && (
            <ComparisonSummaryItem label="Permission Sets">{formatNumber(matches.length - profileCount)}</ComparisonSummaryItem>
          )}
          {hasCategoryLimitedByObject(categories) && (
            <ComparisonSummaryItem label="Objects">{sobjects.length ? formatNumber(sobjects.length) : 'All'}</ComparisonSummaryItem>
          )}
          <ComparisonSummaryItem label="Permission Types">
            {categories.length === PERMISSION_DIFFERENCE_CATEGORIES.length
              ? 'All'
              : `${categories.length} of ${PERMISSION_DIFFERENCE_CATEGORIES.length}`}
            <HelpText className="slds-m-left_xx-small" content={NOT_COMPARED_DESCRIPTION} />
          </ComparisonSummaryItem>
          {sourceReadAt && targetReadAt && !loading && isSameReadTime && (
            <ComparisonSummaryItem label="Compared At">{targetReadAt.toLocaleString()}</ComparisonSummaryItem>
          )}
          {sourceReadAt && targetReadAt && !loading && !isSameReadTime && (
            <>
              <ComparisonSummaryItem label="Source Read At">{sourceReadAt.toLocaleString()}</ComparisonSummaryItem>
              <ComparisonSummaryItem label="Target Read At">{targetReadAt.toLocaleString()}</ComparisonSummaryItem>
            </>
          )}
          {lastApplyReport && (
            <ComparisonSummaryItem label="Last Applied">
              {lastApplyReport.finishedAt.toLocaleString()}
              <button type="button" className="slds-button slds-m-left_x-small" onClick={() => handleDownloadResults(lastApplyReport)}>
                Download Results
              </button>
            </ComparisonSummaryItem>
          )}
        </dl>
        {applySummary && (
          <div className="slds-p-horizontal_small slds-p-top_x-small">
            <ScopedNotification theme={applySummary.theme} allowClose onClose={() => setApplyBannerVisible(false)}>
              {applySummary.message}
            </ScopedNotification>
          </div>
        )}
        {!loading && differences && deselectedCount > 0 && (
          <div className="slds-p-horizontal_small slds-p-top_x-small">
            <ScopedNotification theme="light" allowClose onClose={() => setDeselectedCount(0)}>
              {formatNumber(deselectedCount)} selected {pluralizeFromNumber('difference', deselectedCount)}{' '}
              {deselectedCount === 1 ? 'is not the same as when you reviewed it' : 'are not the same as when you reviewed them'}, and{' '}
              {deselectedCount === 1 ? 'was' : 'were'} deselected.
            </ScopedNotification>
          </div>
        )}
        {!loading && warnings.length > 0 && (
          <div className="slds-p-horizontal_small slds-p-top_x-small">
            <ScopedNotification theme="warning">
              {warnings.map((warning) => (
                <p key={warning}>{warning}</p>
              ))}
              <p>Refresh the comparison to try again.</p>
            </ScopedNotification>
          </div>
        )}
        {loading && (
          <div
            className="slds-m-top_xx-large slds-p-horizontal_small"
            css={css`
              max-width: 36rem;
              margin-inline: auto;
            `}
          >
            <p className="slds-text-heading_small slds-text-align_center slds-m-bottom_small">Comparing permissions ({loadingPercent}%)</p>
            <ProgressIndicator label="Comparison progress" currentValue={loadingPercent} isIndeterminate={loadingPercent === 0} />
            <div className="slds-text-align_center slds-text-color_weak slds-m-top_small" aria-live="polite">
              {!isTargetOnly && (
                <p>
                  {sourceOrg.label}: {sourceProgress?.label || 'Starting'}
                </p>
              )}
              <p>
                {targetOrg.label}: {targetProgress?.label || 'Starting'}
              </p>
              {isLargeComparison && (
                <p className="slds-m-top_small">
                  This is a large comparison and can take a few minutes. To speed it up, go back and select fewer profiles, permission sets
                  or objects.
                </p>
              )}
              <p className="slds-m-top_small">
                <Link to="..">Cancel and go back</Link>
              </p>
            </div>
          </div>
        )}
        {!loading && errorMessage && (
          <div className="slds-p-around_small">
            <ScopedNotification theme="error">
              The comparison could not be completed. {errorMessage}
              <button type="button" className="slds-button slds-m-left_x-small" onClick={handleTryAgain}>
                Try Again
              </button>
            </ScopedNotification>
          </div>
        )}
        {!loading && differences && totalDifferences === 0 && incompleteCategories.length === 0 && (
          <EmptyState headline="No differences" subHeading={`Everything that was compared is the same: ${comparisonScope.join(', ')}.`} />
        )}
        {!loading && differences && totalDifferences === 0 && incompleteCategories.length > 0 && (
          <EmptyState
            headline="Comparison incomplete"
            subHeading={
              isNothingCompared
                ? 'Nothing could be compared. The reason is listed above.'
                : 'No differences were found in what could be compared. What was left out is listed above.'
            }
          />
        )}
        {!loading && differences && totalDifferences > 0 && (
          <>
            <Grid align="spread" verticalAlign="end" wrap className="slds-p-horizontal_small slds-p-vertical_x-small">
              <RadioGroup label="View" hideLabel isButtonGroup>
                <RadioButton
                  id="permission-comparison-view-summary"
                  name="permission-comparison-view"
                  label="Summary"
                  value="summary"
                  checked={view === 'summary'}
                  onChange={() => handleViewChange('summary')}
                />
                {categories.map((differenceCategory) => {
                  const categoryCount = formatNumber(rowsByCategory[differenceCategory].length);
                  const filteredCount = formatNumber(filteredRowsByCategory[differenceCategory].length);
                  const isIncomplete = incompleteCategories.includes(differenceCategory);
                  const categoryLabel =
                    `${PERMISSION_DIFFERENCE_CATEGORY_SHORT_LABELS[differenceCategory]} ` +
                    `(${hasPageFilter ? `${filteredCount} of ${categoryCount}` : categoryCount}${isIncomplete ? ', incomplete' : ''})`;
                  return (
                    <RadioButton
                      key={differenceCategory}
                      id={`permission-comparison-view-${differenceCategory}`}
                      name="permission-comparison-view"
                      label={categoryLabel}
                      value={differenceCategory}
                      checked={view === differenceCategory}
                      onChange={() => handleViewChange(differenceCategory)}
                    />
                  );
                })}
              </RadioGroup>
              {!deployAccess.allowed && (
                <span className="slds-text-color_weak">You can compare and export. {deployAccess.deniedReason}</span>
              )}
              {deployAccess.allowed && (
                <Grid verticalAlign="center">
                  <span className="slds-m-right_small slds-text-color_weak">
                    {formatNumber(selectedRows.length)} selected
                    {selectedTypesLabel && `: ${selectedTypesLabel}`}
                    {hiddenSelectedRowIds.size > 0 && ` (${formatNumber(hiddenSelectedRowIds.size)} hidden by filters)`}
                    {selectedRows.length > 0 && (
                      <button
                        type="button"
                        className="slds-button slds-button_reset slds-text-link_reset slds-text-link slds-m-left_x-small"
                        onClick={handleClearSelection}
                      >
                        Clear
                      </button>
                    )}
                  </span>
                  <Tooltip content={selectAllDescription}>
                    <button
                      type="button"
                      className="slds-button slds-button_neutral"
                      disabled={!selectableRows.length}
                      onClick={() => handleSelectRows(selectableRows)}
                    >
                      Select All {formatNumber(selectableRows.length)} in Every Type
                    </button>
                  </Tooltip>
                </Grid>
              )}
            </Grid>
            <div
              className="slds-p-horizontal_small slds-p-bottom_x-small"
              css={css`
                display: flex;
                flex-wrap: wrap;
                align-items: center;
                gap: 0.5rem;
              `}
            >
              {category && (
                <>
                  <div
                    css={css`
                      width: 20rem;
                    `}
                  >
                    <ComboboxWithItems
                      comboboxProps={{ label: 'Profile or permission set', hideLabel: true, itemLength: 10 }}
                      items={parentItems}
                      selectedItemId={parentKey}
                      onSelected={({ id }) => {
                        // Choosing the same one again does not make the grid report its rows again
                        if (id !== parentKey) {
                          setParentKey(id);
                          setVisibleRowIds(null);
                        }
                      }}
                    />
                  </div>
                  <div
                    css={css`
                      width: 14rem;
                    `}
                  >
                    <ComboboxWithItems
                      comboboxProps={{ label: 'Show', hideLabel: true, itemLength: 7 }}
                      items={applyErrors.size ? [...ROW_FILTER_ITEMS, FAILED_ROW_FILTER_ITEM] : ROW_FILTER_ITEMS}
                      selectedItemId={rowFilter}
                      onSelected={({ id }) => {
                        if (id !== rowFilter) {
                          setRowFilter(id as RowFilter);
                          setVisibleRowIds(null);
                        }
                      }}
                    />
                  </div>
                </>
              )}
              <div
                css={css`
                  width: 20rem;
                `}
              >
                <SearchInput
                  id="permission-comparison-filter"
                  placeholder={category ? 'Filter differences...' : 'Filter profiles and permission sets...'}
                  value={quickFilter || ''}
                  onChange={setQuickFilter}
                />
              </div>
              {category && hasFilter && (
                <span className="slds-text-color_weak">
                  Showing {formatNumber(visibleRowCount)} of {formatNumber(categoryRowCount)}
                  <button type="button" className="slds-button slds-m-left_x-small" onClick={handleClearFilters}>
                    Clear Filters
                  </button>
                </span>
              )}
            </div>
            {category && activeRows.length === 0 && (
              <EmptyState
                omitIllustration
                headline={
                  incompleteCategories.includes(category) && !categoryRowCount
                    ? 'Comparison incomplete'
                    : `No ${PERMISSION_DIFFERENCE_CATEGORY_LABELS[category].toLowerCase()} differences`
                }
                subHeading={getEmptyCategoryDescription(categoryRowCount > 0, incompleteCategories.includes(category))}
              />
            )}
            {!category && (
              <AutoFullHeightContainer fillHeight setHeightAttr delayForSecondTopCalc bottomBuffer={15} recalculateKey={bannerKey}>
                <PermissionComparisonSummaryTable
                  sourceOrg={sourceOrg}
                  targetOrg={targetOrg}
                  summaries={summaries}
                  categories={categories}
                  quickFilter={quickFilter}
                  onReview={handleReviewParent}
                />
              </AutoFullHeightContainer>
            )}
            {category && activeRows.length > 0 && (
              <AutoFullHeightContainer fillHeight setHeightAttr delayForSecondTopCalc bottomBuffer={15} recalculateKey={bannerKey}>
                <DataTable
                  // Columns and rows both change with the category, a fresh grid avoids carrying over filters and sort
                  key={`${category}-${gridVersion}`}
                  aria-label={`${PERMISSION_DIFFERENCE_CATEGORY_LABELS[category]} differences`}
                  columns={columns}
                  data={activeRows}
                  getRowKey={getRowKey}
                  rowHeight={getDifferenceRowHeight}
                  includeQuickFilter
                  quickFilterText={quickFilter}
                  selectedRows={deployAccess.allowed ? selectedRowsByCategory[category] : undefined}
                  isRowSelectable={isDifferenceRowSelectable}
                  onSelectedRowsChange={deployAccess.allowed ? handleSelectedRowsChange : undefined}
                  onSortedAndFilteredRowsChange={handleSortedAndFilteredRowsChange}
                />
              </AutoFullHeightContainer>
            )}
          </>
        )}
      </AutoFullHeightContainer>
    </div>
  );
};

export default PermissionComparisonResults;
