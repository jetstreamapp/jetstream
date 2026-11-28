import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { formatNumber, getOrgType } from '@jetstream/shared/ui-utils';
import { getErrorMessage, pluralizeFromNumber } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import {
  ColumnWithFilter,
  DataTable,
  getWrappedTextRowHeight,
  Icon,
  Modal,
  ProgressIndicator,
  ScopedNotification,
  setColumnFromType,
} from '@jetstream/ui';
import { OrgLabelBadge } from '@jetstream/ui-core';
import { FunctionComponent, useMemo, useState } from 'react';
import { applyPermissionDifferences, ApplyPermissionDifferencesProgress } from './utils/apply-permission-differences';
import {
  PERMISSION_DIFFERENCE_CATEGORIES,
  PERMISSION_DIFFERENCE_CATEGORY_LABELS,
  PermissionApplyResult,
  PermissionDifference,
} from './utils/permission-comparison-types';

const REASON_COLUMN_WIDTH = 340;

interface FailureTableRow {
  id: string;
  parentLabel: string;
  permission: string;
  error: string;
}

const FAILURE_COLUMNS: ColumnWithFilter<FailureTableRow>[] = [
  { ...setColumnFromType('parentLabel', 'text'), name: 'Profile / Permission Set', key: 'parentLabel', width: 200 },
  { ...setColumnFromType('permission', 'text'), name: 'Permission', key: 'permission', width: 240 },
  {
    ...setColumnFromType('error', 'text'),
    name: 'Reason',
    key: 'error',
    width: REASON_COLUMN_WIDTH,
    cellClass: 'slds-text-color_error',
    renderCell: ({ row }) => (
      <div
        title={row.error}
        css={css`
          white-space: pre-wrap;
          overflow-wrap: anywhere;
          line-height: normal;
          overflow: hidden;
        `}
      >
        {row.error}
      </div>
    ),
  },
];

function getFailureRowKey({ id }: FailureTableRow): string {
  return id;
}

function getFailureRowHeight({
  row,
  columnWidths,
}: {
  type: 'ROW' | 'GROUP';
  row: FailureTableRow;
  columnWidths: Record<string, number>;
}): number {
  return getWrappedTextRowHeight(row.error, columnWidths.error ?? REASON_COLUMN_WIDTH);
}

export interface PermissionComparisonApplyModalProps {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  /** Selected rows that can be applied */
  rows: PermissionDifference[];
  /** `results` is set once changes were sent to Salesforce, in which case the comparison is out of date */
  onClose: (results?: Map<string, PermissionApplyResult>) => void;
}

/**
 * Confirms, runs and reports applying the chosen differences to the target org.
 */
export const PermissionComparisonApplyModal: FunctionComponent<PermissionComparisonApplyModalProps> = ({
  sourceOrg,
  targetOrg,
  rows,
  onClose,
}) => {
  const [applying, setApplying] = useState(false);
  const [progress, setProgress] = useState<ApplyPermissionDifferencesProgress | null>(null);
  const [results, setResults] = useState<Map<string, PermissionApplyResult> | null>(null);
  const [fatalError, setFatalError] = useState<string | null>(null);

  const targetIsProduction = getOrgType(targetOrg) === 'Production';

  const countsByCategory = useMemo(
    () =>
      PERMISSION_DIFFERENCE_CATEGORIES.map((category) => ({
        category,
        label: PERMISSION_DIFFERENCE_CATEGORY_LABELS[category],
        count: rows.filter((row) => row.category === category).length,
      })).filter(({ count }) => count > 0),
    [rows],
  );

  const failures = useMemo<FailureTableRow[]>(() => {
    if (!results) {
      return [];
    }
    return rows.flatMap((row) => {
      const result = results.get(row.id);
      if (!result || result.success) {
        return [];
      }
      return [
        {
          id: row.id,
          parentLabel: row.parentLabel,
          permission: `${PERMISSION_DIFFERENCE_CATEGORY_LABELS[row.category]}: ${row.itemName}`,
          error: result.error || 'Unknown error',
        },
      ];
    });
  }, [results, rows]);

  const successCount = useMemo(() => {
    if (!results) {
      return 0;
    }
    return Array.from(results.values()).filter(({ success }) => success).length;
  }, [results]);

  const progressPercent = progress && progress.total > 0 ? Math.min(100, Math.floor((progress.processed / progress.total) * 100)) : 0;

  const modalHeader = useMemo(() => {
    if (!results) {
      return 'Apply Differences';
    }
    if (fatalError || (successCount === 0 && failures.length > 0)) {
      return 'Apply Failed';
    }
    if (failures.length > 0) {
      return 'Changes Applied with Errors';
    }
    return 'Changes Applied';
  }, [results, fatalError, successCount, failures.length]);

  async function handleApply() {
    setApplying(true);
    setFatalError(null);
    try {
      setResults(await applyPermissionDifferences(targetOrg, rows, setProgress));
    } catch (ex) {
      // Individual record failures are reported per row, so this is something unexpected. Some changes may have
      // been made already, which is why an empty result still marks the comparison as out of date on close.
      logger.error('[PERMISSION COMPARISON] apply failed', ex);
      setFatalError(getErrorMessage(ex));
      setResults(new Map());
    } finally {
      setApplying(false);
    }
  }

  function handleClose() {
    onClose(results || undefined);
  }

  return (
    <Modal
      header={modalHeader}
      tagline={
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
            description="to"
          />
          <OrgLabelBadge org={targetOrg} className="slds-m-horizontal_none" />
        </div>
      }
      size={results && failures.length > 0 ? 'lg' : 'md'}
      closeDisabled={applying}
      closeOnBackdropClick={false}
      closeOnEsc={!applying}
      footer={
        results ? (
          <button type="button" className="slds-button slds-button_brand" onClick={handleClose}>
            Close and Refresh Comparison
          </button>
        ) : (
          <>
            <button type="button" className="slds-button slds-button_neutral" disabled={applying} onClick={handleClose}>
              Cancel
            </button>
            <button type="button" className="slds-button slds-button_brand" disabled={applying || !rows.length} onClick={handleApply}>
              Apply {formatNumber(rows.length)} {pluralizeFromNumber('Change', rows.length)} to Target
            </button>
          </>
        )
      }
      onClose={handleClose}
    >
      <div
        css={css`
          min-height: 10rem;
        `}
      >
        {applying && (
          <div className="slds-p-vertical_large">
            <p className="slds-text-heading_small slds-text-align_center slds-m-bottom_small">
              Applying changes to {targetOrg.label} ({progressPercent}%)
            </p>
            <ProgressIndicator
              label="Apply progress"
              currentValue={progressPercent}
              isIndeterminate={!progress || progress.processed === 0}
            />
            <p className="slds-text-align_center slds-text-color_weak slds-m-top_small" aria-live="polite">
              {progress ? `${progress.label} (${formatNumber(progress.processed)} of ${formatNumber(progress.total)})` : 'Starting...'}
            </p>
          </div>
        )}
        {!applying && !results && (
          <>
            {targetIsProduction && (
              <ScopedNotification theme="warning" className="slds-m-bottom_small">
                {targetOrg.label} is a production org. These changes take effect for its users immediately.
              </ScopedNotification>
            )}
            <p>
              Each selected permission in <strong>{targetOrg.label}</strong> will be changed to match <strong>{sourceOrg.label}</strong>.
            </p>
            <p className="slds-m-bottom_small slds-text-color_weak">Nothing is changed in {sourceOrg.label}.</p>
            <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-m-bottom_small">
              <thead>
                <tr className="slds-line-height_reset">
                  <th scope="col">Permission Type</th>
                  <th scope="col" className="slds-text-align_right">
                    Changes
                  </th>
                </tr>
              </thead>
              <tbody>
                {countsByCategory.map(({ category, label, count }) => (
                  <tr key={category}>
                    <th scope="row">{label}</th>
                    <td className="slds-text-align_right">{formatNumber(count)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="slds-text-color_weak">
              Permissions can depend on each other. Object permissions are applied first, then field and tab permissions, then system
              permissions.
            </p>
            <p className="slds-text-color_weak">Anything Salesforce rejects is reported and left unchanged, and the rest still applies.</p>
          </>
        )}
        {!applying && results && (
          <>
            {fatalError && (
              <ScopedNotification theme="error" className="slds-m-bottom_small">
                Applying changes stopped unexpectedly: {fatalError}. Some changes may have been made, refresh the comparison to see the
                current state.
              </ScopedNotification>
            )}
            {!fatalError && failures.length === 0 && (
              <ScopedNotification theme="success" className="slds-m-bottom_small">
                {formatNumber(successCount)} {pluralizeFromNumber('change', successCount)} applied to {targetOrg.label}.
              </ScopedNotification>
            )}
            {!fatalError && failures.length > 0 && (
              <>
                <ScopedNotification theme={successCount > 0 ? 'warning' : 'error'} className="slds-m-bottom_small">
                  {formatNumber(successCount)} {pluralizeFromNumber('change', successCount)} applied, {formatNumber(failures.length)} could
                  not be applied. Failed rows stay in the comparison with the reason.
                </ScopedNotification>
                <div
                  css={css`
                    height: 40vh;
                    min-height: 220px;
                  `}
                >
                  <DataTable
                    aria-label="Failed permission changes"
                    columns={FAILURE_COLUMNS}
                    data={failures}
                    getRowKey={getFailureRowKey}
                    rowHeight={getFailureRowHeight}
                  />
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
};
