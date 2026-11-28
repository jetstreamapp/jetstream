import { css } from '@emotion/react';
import { formatNumber, useGoBackShortcut, usePrimaryActionShortcut } from '@jetstream/shared/ui-utils';
import { pluralizeFromNumber } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import {
  AutoFullHeightContainer,
  ColumnWithFilter,
  DataTable,
  EmptyState,
  FileDownloadModal,
  getModifierKey,
  getWrappedTextRowHeight,
  Grid,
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
import { ConfirmPageChange, fromJetstreamEvents, OrgLabelBadge, RequireMetadataApiBanner } from '@jetstream/ui-core';
import {
  applicationCookieState,
  googleDriveAccessState,
  salesforceOrgsOmitSelectedState,
  selectedOrgState,
  useOperationAccess,
} from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { FunctionComponent, ReactNode, useCallback, useMemo, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';
import * as fromPermissionComparisonState from './permission-comparison.state';
import { PermissionComparisonApplyModal } from './PermissionComparisonApplyModal';
import { usePermissionComparison } from './usePermissionComparison';
import type { PermissionSnapshotProgress } from './utils/load-permission-snapshot';
import {
  getParentTypeLabel,
  getPermissionDifferencesExport,
  PERMISSION_DIFFERENCE_ITEM_LABELS,
} from './utils/permission-comparison-export';
import {
  PERMISSION_DIFFERENCE_CATEGORIES,
  PERMISSION_DIFFERENCE_CATEGORY_LABELS,
  PermissionApplyResult,
  PermissionDifference,
  PermissionDifferenceCategory,
  PermissionSetMatch,
} from './utils/permission-comparison-types';

const HEIGHT_BUFFER = 170;

/** Share of the queries both orgs have finished, as a whole percent */
function getLoadingPercent(progressByOrg: (PermissionSnapshotProgress | null)[]): number {
  const totalSteps = progressByOrg.reduce((total, progress) => total + (progress?.totalSteps || 0), 0);
  const completedSteps = progressByOrg.reduce((total, progress) => total + (progress?.completedSteps || 0), 0);
  // An org that has not reported yet has an unknown number of steps, so nothing is claimed until both have
  if (!totalSteps || progressByOrg.some((progress) => !progress)) {
    return 0;
  }
  return Math.floor((completedSteps / totalSteps) * 100);
}

/** e.g. "4 profiles, 25 permission sets | 5 objects" */
function getComparisonScopeLabel(matches: PermissionSetMatch[], sobjectCount: number): string {
  const profileCount = matches.filter(({ type }) => type === 'Profile').length;
  const permissionSetCount = matches.length - profileCount;
  const parts: string[] = [];
  if (profileCount) {
    parts.push(`${formatNumber(profileCount)} ${pluralizeFromNumber('profile', profileCount)}`);
  }
  if (permissionSetCount) {
    parts.push(`${formatNumber(permissionSetCount)} permission ${pluralizeFromNumber('set', permissionSetCount)}`);
  }
  const objectScope = sobjectCount ? `${formatNumber(sobjectCount)} ${pluralizeFromNumber('object', sobjectCount)}` : 'all objects';
  return `${parts.join(', ')} | ${objectScope}`;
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

type SelectedRowsByCategory = Record<PermissionDifferenceCategory, Set<string>>;

/** A difference plus what the grid needs to show about it */
type PermissionDifferenceRow = PermissionDifference & {
  parentTypeLabel: string;
  /** Why the row cannot be applied, or why the last attempt to apply it failed */
  status: string;
  statusType: 'blocked' | 'failed' | null;
};

function getEmptySelection(): SelectedRowsByCategory {
  return { object: new Set(), field: new Set(), tab: new Set(), system: new Set() };
}

const NOTES_COLUMN_WIDTH = 380;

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
  return getWrappedTextRowHeight(row.status, columnWidths.status ?? NOTES_COLUMN_WIDTH);
}

function getColumns(
  category: PermissionDifferenceCategory,
  sourceOrg: SalesforceOrgUi,
  targetOrg: SalesforceOrgUi,
): ColumnWithFilter<PermissionDifferenceRow>[] {
  const columns: ColumnWithFilter<PermissionDifferenceRow>[] = [
    {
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
    },
    {
      ...setColumnFromType('parentLabel', 'text'),
      name: 'Profile / Permission Set',
      key: 'parentLabel',
      width: 260,
      renderCell: renderTruncatedCell,
    },
    { ...setColumnFromType('parentTypeLabel', 'text'), name: 'Type', key: 'parentTypeLabel', width: 140 },
  ];
  if (category === 'field') {
    columns.push({
      ...setColumnFromType('sobject', 'text'),
      name: 'Object',
      key: 'sobject',
      width: 220,
      renderCell: renderTruncatedCell,
    });
  }
  columns.push(
    {
      ...setColumnFromType('itemLabel', 'text'),
      name: PERMISSION_DIFFERENCE_ITEM_LABELS[category],
      key: 'itemLabel',
      width: category === 'system' ? 320 : 240,
      renderCell: renderTruncatedCell,
    },
    {
      ...setColumnFromType('sourceDisplay', 'text'),
      name: `Source: ${sourceOrg.label}`,
      key: 'sourceDisplay',
      width: 230,
      renderCell: renderTruncatedCell,
    },
    {
      ...setColumnFromType('targetDisplay', 'text'),
      name: `Target: ${targetOrg.label}`,
      key: 'targetDisplay',
      width: 230,
      renderCell: renderTruncatedCell,
    },
    {
      ...setColumnFromType('changeDisplay', 'text'),
      name: 'Change to Target',
      key: 'changeDisplay',
      width: 260,
      renderCell: renderTruncatedCell,
    },
    {
      ...setColumnFromType('status', 'text'),
      name: 'Notes',
      key: 'status',
      width: NOTES_COLUMN_WIDTH,
      renderCell: renderNotesCell,
      cellClass: ({ statusType }) => (statusType === 'failed' ? 'slds-text-color_error' : statusType ? 'slds-text-color_weak' : null),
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

  const { loading, sourceProgress, targetProgress, errorMessage, differences, compare } = usePermissionComparison(
    sourceOrg,
    targetOrg,
    matches,
    sobjects,
  );

  const loadingPercent = getLoadingPercent([sourceProgress, targetProgress]);
  const comparisonScopeLabel = useMemo(() => getComparisonScopeLabel(matches, sobjects.length), [matches, sobjects.length]);

  /** The permission type the user picked, null until they pick one */
  const [chosenCategory, setChosenCategory] = useState<PermissionDifferenceCategory | null>(null);
  const [quickFilter, setQuickFilter] = useState<string | null>(null);
  const [selectedRowsByCategory, setSelectedRowsByCategory] = useState<SelectedRowsByCategory>(getEmptySelection);
  /** Failures from the last apply, kept so the reason stays visible on the row after the comparison refreshes */
  const [applyErrors, setApplyErrors] = useState<Map<string, string>>(() => new Map());
  const [applyModalOpen, setApplyModalOpen] = useState(false);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [visibleRowCount, setVisibleRowCount] = useState<number | null>(null);

  const rowsByCategory = useMemo(() => {
    const output: Record<PermissionDifferenceCategory, PermissionDifferenceRow[]> = { object: [], field: [], tab: [], system: [] };
    if (!differences) {
      return output;
    }
    PERMISSION_DIFFERENCE_CATEGORIES.forEach((differenceCategory) => {
      output[differenceCategory] = differences[differenceCategory].map((row): PermissionDifferenceRow => {
        const applyError = applyErrors.get(row.id);
        let status = '';
        let statusType: PermissionDifferenceRow['statusType'] = null;
        if (row.blockedReason) {
          status = `Cannot be applied: ${row.blockedReason}`;
          statusType = 'blocked';
        } else if (applyError) {
          status = `Failed: ${applyError}`;
          statusType = 'failed';
        }
        return { ...row, parentTypeLabel: getParentTypeLabel(row), status, statusType };
      });
    });
    return output;
  }, [differences, applyErrors]);

  // Until a type is picked, open on the first one that has differences rather than an empty grid
  const category =
    chosenCategory ||
    PERMISSION_DIFFERENCE_CATEGORIES.find((differenceCategory) => rowsByCategory[differenceCategory].length > 0) ||
    'object';

  const columns = useMemo(() => (targetOrg ? getColumns(category, sourceOrg, targetOrg) : []), [category, sourceOrg, targetOrg]);

  const { selectedRows, selectedCountByCategory } = useMemo(() => {
    const counts: Record<PermissionDifferenceCategory, number> = { object: 0, field: 0, tab: 0, system: 0 };
    const rows = PERMISSION_DIFFERENCE_CATEGORIES.flatMap((differenceCategory) => {
      const matched = rowsByCategory[differenceCategory].filter(
        ({ id, blockedReason }) => !blockedReason && selectedRowsByCategory[differenceCategory].has(id),
      );
      counts[differenceCategory] = matched.length;
      return matched;
    });
    return { selectedRows: rows, selectedCountByCategory: counts };
  }, [rowsByCategory, selectedRowsByCategory]);

  const totalDifferences = PERMISSION_DIFFERENCE_CATEGORIES.reduce((total, key) => total + rowsByCategory[key].length, 0);
  const exportData = useMemo(
    () => (differences && targetOrg ? getPermissionDifferencesExport(differences, sourceOrg.label, targetOrg.label) : null),
    [differences, sourceOrg.label, targetOrg],
  );

  const handleSelectedRowsChange = useCallback(
    (selectedRowIds: Set<string>) => {
      setSelectedRowsByCategory((prevSelection) => ({ ...prevSelection, [category]: selectedRowIds }));
    },
    [category],
  );

  const handleSortedAndFilteredRowsChange = useCallback((rows: readonly PermissionDifferenceRow[]) => {
    setVisibleRowCount(rows.length);
  }, []);

  function handleClearSelection() {
    setSelectedRowsByCategory(getEmptySelection());
  }

  function handleCategoryChange(nextCategory: PermissionDifferenceCategory) {
    setChosenCategory(nextCategory);
    setVisibleRowCount(null);
  }

  function handleRefresh() {
    setSelectedRowsByCategory(getEmptySelection());
    setApplyErrors(new Map());
    setVisibleRowCount(null);
    compare();
  }

  function handleApplyModalClose(results?: Map<string, PermissionApplyResult>) {
    setApplyModalOpen(false);
    if (!results) {
      return;
    }
    // Target record ids are stale once anything was written, so the comparison is always re-read
    const nextApplyErrors = new Map<string, string>();
    results.forEach(({ rowId, success, error }) => {
      if (!success) {
        nextApplyErrors.set(rowId, error || 'Unknown error');
      }
    });
    setApplyErrors(nextApplyErrors);
    setSelectedRowsByCategory(getEmptySelection());
    setVisibleRowCount(null);
    compare();
  }

  const applyDisabled = loading || !deployAccess.allowed || selectedRows.length === 0;

  function handleOpenApplyModal() {
    setApplyModalOpen(true);
  }

  usePrimaryActionShortcut(handleOpenApplyModal, { disabled: applyDisabled || applyModalOpen });
  useGoBackShortcut(() => navigate('..'), { disabled: applyModalOpen || exportModalOpen });

  if (!targetOrg || !matches.length) {
    return <Navigate to=".." replace />;
  }

  const activeRows = rowsByCategory[category];
  const isFiltered = visibleRowCount !== null && visibleRowCount !== activeRows.length;

  return (
    <div>
      {/* Leaving while the apply modal is open could abandon changes that are part way through */}
      <ConfirmPageChange actionInProgress={applyModalOpen} />
      {applyModalOpen && (
        <PermissionComparisonApplyModal sourceOrg={sourceOrg} targetOrg={targetOrg} rows={selectedRows} onClose={handleApplyModalClose} />
      )}
      {exportModalOpen && exportData && (
        <FileDownloadModal
          org={sourceOrg}
          googleIntegrationEnabled={hasGoogleDriveAccess}
          googleShowUpgradeToPro={googleShowUpgradeToPro}
          google_apiKey={google_apiKey}
          google_appId={google_appId}
          google_clientId={google_clientId}
          modalHeader="Export Permission Differences"
          modalTagline={
            <div
              css={css`
                display: flex;
                flex-wrap: wrap;
                align-items: center;
                justify-content: center;
                gap: 0.25rem 0.5rem;
                max-width: 100%;
              `}
            >
              <OrgLabelBadge org={sourceOrg} className="slds-m-horizontal_none" />
              <Icon
                type="utility"
                icon="forward"
                className="slds-icon slds-icon-text-default slds-icon_xx-small"
                omitContainer
                description="compared with"
              />
              <OrgLabelBadge org={targetOrg} className="slds-m-horizontal_none" />
            </div>
          }
          data={exportData.data}
          header={exportData.header}
          fileNameParts={['permission', 'differences']}
          allowedTypes={['xlsx']}
          onModalClose={() => setExportModalOpen(false)}
          emitUploadToGoogleEvent={fromJetstreamEvents.emit}
        />
      )}
      <RequireMetadataApiBanner />
      <Toolbar>
        <ToolbarItemGroup>
          <Tooltip
            openDelay={500}
            content={
              <div className="slds-p-bottom_small">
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
          >
            <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" />
            <span>Refresh Comparison</span>
          </button>
          <button
            className="slds-button slds-button_neutral collapsible-button collapsible-button-xs"
            onClick={() => setExportModalOpen(true)}
            disabled={loading || !totalDifferences}
            title="Export"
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
            <button className="slds-button slds-button_brand slds-m-left_xx-small" onClick={handleOpenApplyModal} disabled={applyDisabled}>
              <Icon type="utility" icon="upload" className="slds-button__icon slds-button__icon_left" />
              Apply {selectedRows.length ? `${formatNumber(selectedRows.length)} ` : ''}to Target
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
          <ComparisonSummaryItem label="Comparing">{comparisonScopeLabel}</ComparisonSummaryItem>
        </dl>
        {loading && (
          <div
            className="slds-m-top_xx-large slds-m-horizontal_auto slds-p-horizontal_small"
            css={css`
              max-width: 36rem;
            `}
          >
            <p className="slds-text-heading_small slds-text-align_center slds-m-bottom_small">Comparing permissions ({loadingPercent}%)</p>
            <ProgressIndicator label="Comparison progress" currentValue={loadingPercent} isIndeterminate={loadingPercent === 0} />
            <div className="slds-text-align_center slds-text-color_weak slds-m-top_small" aria-live="polite">
              <p>
                {sourceOrg.label}: {sourceProgress?.label || 'Starting'}
              </p>
              <p>
                {targetOrg.label}: {targetProgress?.label || 'Starting'}
              </p>
            </div>
          </div>
        )}
        {!loading && errorMessage && (
          <div className="slds-p-around_small">
            <ScopedNotification theme="error">
              The comparison could not be completed. {errorMessage}
              <button type="button" className="slds-button slds-m-left_x-small" onClick={handleRefresh}>
                Try Again
              </button>
            </ScopedNotification>
          </div>
        )}
        {!loading && differences && totalDifferences === 0 && (
          <EmptyState
            headline="No differences"
            subHeading="The selected profiles and permission sets have the same object, field, tab and system permissions in both orgs."
          />
        )}
        {!loading && differences && totalDifferences > 0 && (
          <>
            <Grid align="spread" verticalAlign="end" wrap className="slds-p-horizontal_small slds-p-vertical_x-small">
              <RadioGroup label="Permission type" hideLabel isButtonGroup>
                {PERMISSION_DIFFERENCE_CATEGORIES.map((differenceCategory) => {
                  const categoryCount = rowsByCategory[differenceCategory].length;
                  const categorySelectedCount = selectedCountByCategory[differenceCategory];
                  const categoryLabel =
                    categorySelectedCount > 0
                      ? `${PERMISSION_DIFFERENCE_CATEGORY_LABELS[differenceCategory]} (${formatNumber(categorySelectedCount)} of ${formatNumber(categoryCount)} selected)`
                      : `${PERMISSION_DIFFERENCE_CATEGORY_LABELS[differenceCategory]} (${formatNumber(categoryCount)})`;
                  return (
                    <RadioButton
                      key={differenceCategory}
                      id={`permission-comparison-category-${differenceCategory}`}
                      name="permission-comparison-category"
                      label={categoryLabel}
                      value={differenceCategory}
                      checked={category === differenceCategory}
                      onChange={(value) => handleCategoryChange(value as PermissionDifferenceCategory)}
                    />
                  );
                })}
              </RadioGroup>
              <Grid verticalAlign="center">
                {isFiltered && (
                  <span className="slds-m-right_small slds-text-color_weak">
                    Showing {formatNumber(visibleRowCount)} of {formatNumber(activeRows.length)}
                  </span>
                )}
                <span className="slds-m-right_small slds-text-color_weak">
                  {formatNumber(selectedRows.length)} selected to apply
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
                <SearchInput
                  id="permission-comparison-filter"
                  placeholder="Filter differences..."
                  value={quickFilter || ''}
                  onChange={setQuickFilter}
                />
              </Grid>
            </Grid>
            {activeRows.length === 0 && (
              <EmptyState
                omitIllustration
                headline={`No ${PERMISSION_DIFFERENCE_CATEGORY_LABELS[category].toLowerCase()} differences`}
                subHeading="Choose another permission type to review its differences."
              />
            )}
            {activeRows.length > 0 && (
              <AutoFullHeightContainer fillHeight setHeightAttr delayForSecondTopCalc bottomBuffer={15} recalculateKey={category}>
                <DataTable
                  // Columns and rows both change with the category, a fresh grid avoids carrying over filters and sort
                  key={category}
                  aria-label={`${PERMISSION_DIFFERENCE_CATEGORY_LABELS[category]} differences`}
                  columns={columns}
                  data={activeRows}
                  getRowKey={getRowKey}
                  rowHeight={getDifferenceRowHeight}
                  includeQuickFilter
                  quickFilterText={quickFilter}
                  selectedRows={selectedRowsByCategory[category]}
                  isRowSelectable={isDifferenceRowSelectable}
                  onSelectedRowsChange={handleSelectedRowsChange}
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
