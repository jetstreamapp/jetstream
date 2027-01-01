import { css } from '@emotion/react';
import {
  comparePermissionExportsInWorker,
  getPermissionComparisonCsvRows,
  PERMISSION_CHANGE_CATEGORY_LABELS,
  PERMISSION_COMPARISON_CSV_HEADER,
  type PermissionChange,
  type PermissionExportComparison,
  type PermissionFindingChange,
} from '@jetstream/feature/analysis-shared';
import { logger } from '@jetstream/shared/client-logger';
import { MIME_TYPES } from '@jetstream/shared/constants';
import { formatNumber, prepareCsvFile, saveFile } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { AnalysisJobHistoryItem, SalesforceOrgUi } from '@jetstream/types';
import {
  AutoFullHeightContainer,
  Checkbox,
  ColumnWithFilter,
  ComboboxWithItems,
  DataTable,
  Icon,
  Modal,
  ScopedNotification,
  Spinner,
  Tabs,
} from '@jetstream/ui';
import { getDexieDb } from '@jetstream/ui/db';
import { useLiveQuery } from 'dexie-react-hooks';
import { FunctionComponent, useEffect, useMemo, useState } from 'react';

type ComparisonState = { status: 'loading' } | { status: 'error'; message: string } | PermissionExportComparison;

export interface PermissionAnalysisCompareTabProps {
  org: SalesforceOrgUi;
  currentRow: AnalysisJobHistoryItem;
  /** Names of the profiles and permission sets in the current run, shown before running it again */
  selectionNames: string[];
  baselineKey: string | null;
  onBaselineChange: (baselineKey: string) => void;
  onRunAgain: () => void;
  /** Opens one of this run's result tabs */
  onOpenTab: (tabId: string) => void;
}

const CATEGORY_TAB_IDS: Record<PermissionChange['category'], string> = {
  permissionSet: 'permission-sets',
  object: 'object-permissions',
  field: 'field-permissions',
  tab: 'tab-visibility',
  system: 'permission-sets',
  assignment: 'assignments',
  groupMembership: 'permission-set-groups',
  muting: 'permission-set-groups',
};

function sortedRequestPayload(row: AnalysisJobHistoryItem): string {
  const { profileIds, permissionSetIds, objectApiNames } = row.requestPayload ?? {};
  return JSON.stringify([profileIds, permissionSetIds, objectApiNames].map((values) => (Array.isArray(values) ? [...values].sort() : [])));
}

function formatRunLabel(row: AnalysisJobHistoryItem): string {
  return `${row.createdAt.toLocaleString()}${row.pinned ? ' (pinned)' : ''}`;
}

function getRowKey({ key }: { key: string }): string {
  return key;
}

/** Compares the open run to an older saved run of the same org. Reads only local data. */
export const PermissionAnalysisCompareTab: FunctionComponent<PermissionAnalysisCompareTabProps> = ({
  org,
  currentRow,
  selectionNames,
  baselineKey,
  onBaselineChange,
  onRunAgain,
  onOpenTab,
}) => {
  const [comparison, setComparison] = useState<ComparisonState | null>(null);
  const [isRunAgainOpen, setIsRunAgainOpen] = useState(false);
  const [pinOnRunAgain, setPinOnRunAgain] = useState(true);

  const olderRuns = useLiveQuery(
    () =>
      getDexieDb()
        .analysis_job_history.where('[org+jobType+createdAt]')
        .between(
          [currentRow.org, 'permission_export', new Date(0)],
          [currentRow.org, 'permission_export', currentRow.createdAt],
          true,
          false,
        )
        .sortBy('createdAt')
        .then((rows) => rows.reverse().filter((row) => row.status === 'completed' && row.resultBlob)),
    [currentRow.org, currentRow.createdAt],
  );

  // Prefer a pinned run of the same selection, then any run of the same selection
  const defaultBaseline = useMemo(() => {
    const sameSelection = olderRuns?.filter((row) => sortedRequestPayload(row) === sortedRequestPayload(currentRow)) ?? [];
    return sameSelection.find(({ pinned }) => pinned) ?? sameSelection[0] ?? olderRuns?.[0];
  }, [olderRuns, currentRow]);

  const baseline = baselineKey ? olderRuns?.find(({ key }) => key === baselineKey) : defaultBaseline;
  const isBaselineMissing = !!baselineKey && !!olderRuns && !baseline;
  const selectedBaselineKey = baseline?.key;

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- drop the previous result while the next one is computed
    setComparison(null);
    if (!selectedBaselineKey) {
      return;
    }
    let cancelled = false;
    setComparison({ status: 'loading' });
    (async () => {
      const [baselineRow, row] = await getDexieDb().analysis_job_history.bulkGet([selectedBaselineKey, currentRow.key]);
      if (!baselineRow?.resultBlob || !row?.resultBlob) {
        throw new Error('A saved run is no longer available.');
      }
      return comparePermissionExportsInWorker({ baselineBlob: baselineRow.resultBlob, currentBlob: row.resultBlob });
    })()
      .then((result) => {
        if (!cancelled) {
          setComparison(result);
        }
      })
      .catch((ex) => {
        logger.error('Failed to compare permission exports', ex);
        if (!cancelled) {
          setComparison({ status: 'error', message: getErrorMessage(ex) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedBaselineKey, currentRow.key]);

  const baselineItems = useMemo(
    () => (olderRuns ?? []).map((row) => ({ id: row.key, value: row.key, label: formatRunLabel(row) })),
    [olderRuns],
  );

  function handleDownload() {
    if (comparison?.status !== 'compared' || !baseline) {
      return;
    }
    const rows = getPermissionComparisonCsvRows(comparison, { baselineDate: baseline.createdAt, currentDate: currentRow.createdAt });
    saveFile(
      prepareCsvFile(rows, PERMISSION_COMPARISON_CSV_HEADER, { escapeFormulae: true }),
      `permission-changes-${currentRow.createdAt.toISOString().slice(0, 10)}.csv`,
      MIME_TYPES.CSV,
    );
  }

  const changeColumns = useMemo<ColumnWithFilter<PermissionChange>[]>(
    () => [
      { name: 'Change', key: 'change', width: 110, filters: ['SET'] },
      {
        name: 'Type',
        key: 'category',
        width: 210,
        filters: ['SET'],
        getValue: ({ row }) => PERMISSION_CHANGE_CATEGORY_LABELS[row.category],
        renderCell: ({ row }) => (
          <button type="button" className="slds-button" onClick={() => onOpenTab(CATEGORY_TAB_IDS[row.category])}>
            {PERMISSION_CHANGE_CATEGORY_LABELS[row.category]}
          </button>
        ),
      },
      { name: 'Profile / Permission Set / Group', key: 'parentLabel', width: 280, filters: ['TEXT', 'SET'] },
      { name: 'Target', key: 'target', width: 320, filters: ['TEXT', 'SET'] },
      { name: 'Permission', key: 'permission', width: 200, filters: ['SET'] },
    ],
    [onOpenTab],
  );

  const findingColumns = useMemo<ColumnWithFilter<PermissionFindingChange>[]>(
    () => [
      { name: 'Change', key: 'change', width: 110, filters: ['SET'] },
      { name: 'Severity', key: 'severity', width: 110, filters: ['SET'] },
      { name: 'Profile / Permission Set', key: 'parentLabel', width: 260, filters: ['TEXT', 'SET'] },
      { name: 'Target', key: 'target', width: 260, filters: ['TEXT', 'SET'] },
      { name: 'Message', key: 'message', width: 700, filters: ['TEXT'] },
    ],
    [],
  );

  function renderResults() {
    if (comparison?.status === 'loading') {
      return (
        <div className="slds-is-relative slds-p-vertical_xx-large">
          <Spinner />
        </div>
      );
    }
    if (comparison?.status === 'error') {
      return <ScopedNotification theme="error">{comparison.message}</ScopedNotification>;
    }
    if (comparison?.status === 'incomparable') {
      return <ScopedNotification theme="warning">{comparison.reasons.join(' ')}</ScopedNotification>;
    }
    if (comparison?.status !== 'compared') {
      return null;
    }
    const { changes, findings, warnings } = comparison;
    const addedCount = changes.filter(({ change }) => change === 'added').length;
    const newCount = findings.status === 'compared' ? findings.changes.filter(({ change }) => change === 'new').length : 0;

    return (
      <div>
        {warnings.length > 0 && (
          <ScopedNotification theme="warning" className="slds-m-bottom_x-small">
            {warnings.join(' ')}
          </ScopedNotification>
        )}
        <Tabs
          initialActiveId="compare-changes"
          tabs={[
            {
              id: 'compare-changes',
              title: `Grants and assignments (${formatNumber(addedCount)} added, ${formatNumber(changes.length - addedCount)} removed)`,
              titleText: 'Grants and assignments',
              content: (
                <AutoFullHeightContainer fillHeight setHeightAttr bottomBuffer={15}>
                  <DataTable
                    columns={changeColumns as unknown as ColumnWithFilter<PermissionChange>[]}
                    data={changes}
                    getRowKey={getRowKey}
                    includeQuickFilter
                  />
                </AutoFullHeightContainer>
              ),
            },
            {
              id: 'compare-issues',
              title:
                findings.status === 'compared'
                  ? `Issues (${formatNumber(newCount)} new, ${formatNumber(findings.changes.length - newCount)} resolved)`
                  : 'Issues (not compared)',
              titleText: 'Issues',
              content:
                findings.status === 'compared' ? (
                  <div>
                    <p className="slds-text-body_small slds-text-color_weak slds-p-vertical_xx-small">
                      {formatNumber(findings.unchangedCount)} issues are in both runs. Both runs were checked with the current rules.
                    </p>
                    <AutoFullHeightContainer fillHeight setHeightAttr bottomBuffer={15}>
                      <DataTable columns={findingColumns} data={findings.changes} getRowKey={getRowKey} includeQuickFilter />
                    </AutoFullHeightContainer>
                  </div>
                ) : (
                  <ScopedNotification theme="warning" className="slds-m-top_x-small">
                    {findings.reason}
                  </ScopedNotification>
                ),
            },
          ]}
        />
      </div>
    );
  }

  const objectScope = Array.isArray(currentRow.requestPayload?.objectApiNames) ? currentRow.requestPayload.objectApiNames : [];

  return (
    <div className="slds-p-around_x-small">
      <div
        css={css`
          display: flex;
          flex-wrap: wrap;
          align-items: flex-end;
          gap: 0.5rem;
        `}
        className="slds-m-bottom_x-small"
      >
        <div
          css={css`
            min-width: 280px;
          `}
        >
          <ComboboxWithItems
            comboboxProps={{ label: 'Baseline', placeholder: 'No older runs', disabled: baselineItems.length === 0, itemLength: 7 }}
            items={baselineItems}
            selectedItemId={selectedBaselineKey}
            onSelected={(item) => onBaselineChange(item.id)}
          />
        </div>
        <button
          type="button"
          className="slds-button slds-button_neutral"
          onClick={() => getDexieDb().analysis_job_history.update(currentRow.key, { pinned: !currentRow.pinned })}
        >
          <Icon
            type="utility"
            icon={currentRow.pinned ? 'pinned' : 'pin'}
            className="slds-button__icon slds-button__icon_left"
            omitContainer
          />
          {currentRow.pinned ? 'Unpin this run' : 'Pin this run'}
        </button>
        <button type="button" className="slds-button slds-button_neutral" onClick={() => setIsRunAgainOpen(true)}>
          Run again with this selection
        </button>
        <button
          type="button"
          className="slds-button slds-button_neutral"
          disabled={comparison?.status !== 'compared'}
          onClick={handleDownload}
        >
          Download CSV
        </button>
      </div>
      <p className="slds-text-body_small slds-text-color_weak slds-m-bottom_x-small">
        These are configuration changes observed between two saved runs. They do not show effective user access, why something changed, or
        who changed it.
      </p>
      {isBaselineMissing && (
        <ScopedNotification theme="warning" className="slds-m-bottom_x-small">
          That baseline run was deleted or has expired. Pick another one.
        </ScopedNotification>
      )}
      {olderRuns?.length === 0 && (
        <ScopedNotification theme="info">
          There is no older run to compare to. Pin this run so it is kept, then run it again after your next change. Unpinned runs are
          deleted after 14 days.
        </ScopedNotification>
      )}
      {renderResults()}

      {isRunAgainOpen && (
        <Modal
          header="Run again with this selection"
          onClose={() => setIsRunAgainOpen(false)}
          footer={
            <div>
              <button type="button" className="slds-button slds-button_neutral" onClick={() => setIsRunAgainOpen(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="slds-button slds-button_brand"
                onClick={async () => {
                  setIsRunAgainOpen(false);
                  if (pinOnRunAgain) {
                    await getDexieDb().analysis_job_history.update(currentRow.key, { pinned: true });
                  }
                  onRunAgain();
                }}
              >
                Run analysis
              </button>
            </div>
          }
        >
          <dl className="slds-list_horizontal slds-wrap">
            <dt className="slds-item_label slds-text-color_weak">Org</dt>
            <dd className="slds-item_detail">
              {org.label} ({org.organizationId})
            </dd>
            <dt className="slds-item_label slds-text-color_weak">Salesforce user</dt>
            <dd className="slds-item_detail">{org.username}</dd>
            <dt className="slds-item_label slds-text-color_weak">This run</dt>
            <dd className="slds-item_detail">{currentRow.createdAt.toLocaleString()}</dd>
            <dt className="slds-item_label slds-text-color_weak">Selection</dt>
            <dd className="slds-item_detail">{selectionNames.join(', ')}</dd>
            <dt className="slds-item_label slds-text-color_weak">Objects</dt>
            <dd className="slds-item_detail">{objectScope.length > 0 ? objectScope.join(', ') : 'All objects'}</dd>
          </dl>
          <Checkbox
            id="permission-compare-pin"
            className="slds-m-top_small"
            label="Pin this run so it is kept as a baseline"
            checked={pinOnRunAgain}
            onChange={setPinOnRunAgain}
          />
        </Modal>
      )}
    </div>
  );
};
