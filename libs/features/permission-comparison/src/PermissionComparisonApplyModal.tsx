import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { formatNumber, getOrgType } from '@jetstream/shared/ui-utils';
import { getErrorMessage, pluralizeFromNumber } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import {
  Checkbox,
  ColumnWithFilter,
  DataTable,
  getWrappedTextRowHeight,
  Modal,
  ProgressIndicator,
  ScopedNotification,
  setColumnFromType,
  Tooltip,
} from '@jetstream/ui';
import { useOperationAccess } from '@jetstream/ui/app-state';
import { FunctionComponent, useMemo, useRef, useState } from 'react';
import { OrgDirection } from './OrgDirection';
import { PermissionChangeText } from './PermissionChangeText';
import type { OwnAccessParentIds } from './useOwnAccessParentIds';
import {
  applyPermissionDifferences,
  ApplyPermissionDifferencesProgress,
  PermissionApplyNotStartedError,
} from './utils/apply-permission-differences';
import { getApplyReportSummary } from './utils/apply-report-summary';
import {
  isSuccessfulOutcome,
  PERMISSION_APPLY_OUTCOME_LABELS,
  PermissionApplyReport,
  PermissionChangeDirection,
  PermissionDifference,
  PermissionDifferencesByCategory,
} from './utils/permission-comparison-types';
import { getPermissionItemLabel, getPermissionTypeLabel, getTargetParentName } from './utils/permission-row-labels';
import { formatPermissionValue } from './utils/permission-value-formatters';
import { getGrantOnlyRows, getPermissionChangeReview, getRelatedChanges } from './utils/review-permission-changes';

const REASON_COLUMN_WIDTH = 380;
const CHANGE_COLUMN_WIDTH = 240;
const MAX_LISTED_RELATED_CHANGES = 5;

const DIRECTION_LABELS: Record<PermissionChangeDirection, string> = {
  grant: 'Grant',
  revoke: 'Revoke',
  mixed: 'Grant and Revoke',
};

/** Access that goes away is what needs checking the most, so it is listed first */
const DIRECTION_REVIEW_ORDER: PermissionChangeDirection[] = ['revoke', 'mixed', 'grant'];

interface ChangeTableRow {
  id: string;
  effect: string;
  direction: PermissionChangeDirection;
  parentName: string;
  type: string;
  permission: string;
  change: string;
  before: string;
  after: string;
  requiredBy: string;
  apiName: string;
}

const REQUIRED_BY_COLUMN: ColumnWithFilter<ChangeTableRow> = {
  ...setColumnFromType('requiredBy', 'text'),
  name: 'Added For',
  key: 'requiredBy',
  width: 200,
};

function getChangeColumns(hasRelatedChanges: boolean): ColumnWithFilter<ChangeTableRow>[] {
  return [
    { ...setColumnFromType('effect', 'text'), name: 'Effect', key: 'effect', width: 140 },
    { ...setColumnFromType('parentName', 'text'), name: 'Profile / Permission Set in Target', key: 'parentName', width: 230 },
    { ...setColumnFromType('type', 'text'), name: 'Type', key: 'type', width: 140 },
    { ...setColumnFromType('permission', 'text'), name: 'Permission', key: 'permission', width: 220 },
    {
      ...setColumnFromType('change', 'text'),
      name: 'Change to Target',
      key: 'change',
      width: CHANGE_COLUMN_WIDTH,
      renderCell: ({ row }) => <PermissionChangeText changeDisplay={row.change} direction={row.direction} />,
    },
    ...(hasRelatedChanges ? [REQUIRED_BY_COLUMN] : []),
    { ...setColumnFromType('before', 'text'), name: 'Target Now', key: 'before', width: 170 },
    { ...setColumnFromType('after', 'text'), name: 'Target After', key: 'after', width: 170 },
    { ...setColumnFromType('apiName', 'text'), name: 'API Name', key: 'apiName', width: 220 },
  ];
}

interface ProblemTableRow {
  id: string;
  outcome: string;
  parentName: string;
  type: string;
  permission: string;
  reason: string;
}

const PROBLEM_COLUMNS: ColumnWithFilter<ProblemTableRow>[] = [
  { ...setColumnFromType('outcome', 'text'), name: 'Outcome', key: 'outcome', width: 190 },
  { ...setColumnFromType('parentName', 'text'), name: 'Profile / Permission Set in Target', key: 'parentName', width: 230 },
  { ...setColumnFromType('type', 'text'), name: 'Type', key: 'type', width: 140 },
  { ...setColumnFromType('permission', 'text'), name: 'Permission', key: 'permission', width: 220 },
  {
    ...setColumnFromType('reason', 'text'),
    name: 'Reason',
    key: 'reason',
    width: REASON_COLUMN_WIDTH,
    renderCell: ({ row }) => (
      <div
        title={row.reason}
        css={css`
          white-space: pre-wrap;
          overflow-wrap: anywhere;
          line-height: normal;
          overflow: hidden;
        `}
      >
        {row.reason}
      </div>
    ),
  },
];

function getTableRowKey({ id }: { id: string }): string {
  return id;
}

function getProblemRowHeight({ row, columnWidths }: { row: ProblemTableRow; columnWidths: Record<string, number> }): number {
  return getWrappedTextRowHeight(row.reason, columnWidths.reason ?? REASON_COLUMN_WIDTH);
}

function getChangeRowHeight({ row, columnWidths }: { row: ChangeTableRow; columnWidths: Record<string, number> }): number {
  return getWrappedTextRowHeight(row.change, columnWidths.change ?? CHANGE_COLUMN_WIDTH);
}

function getCountLabel(count: number, noun: string): string {
  return `${formatNumber(count)} ${pluralizeFromNumber(noun, count)}`;
}

export interface PermissionComparisonApplyModalProps {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  /** Selected rows that can be applied */
  rows: PermissionDifference[];
  /** Every difference, used to suggest changes the selected ones depend on */
  differences: PermissionDifferencesByCategory;
  /** False when object permissions were left out of the comparison, so missing object access cannot be noticed */
  objectPermissionsCompared: boolean;
  /** Selected rows the filters on the page are hiding */
  hiddenRowIds: ReadonlySet<string>;
  ownAccess: OwnAccessParentIds;
  /** Set while another modal is shown on top of this one */
  hide?: boolean;
  onDownloadResults: (report: PermissionApplyReport) => void;
  /** `report` is set once changes may have been sent to Salesforce, in which case the comparison is out of date */
  onClose: (report?: PermissionApplyReport) => void;
}

/**
 * Reviews, confirms, runs and reports applying the chosen differences to the target org.
 */
export const PermissionComparisonApplyModal: FunctionComponent<PermissionComparisonApplyModalProps> = ({
  sourceOrg,
  targetOrg,
  rows: selectedRows,
  differences,
  objectPermissionsCompared,
  hiddenRowIds,
  ownAccess,
  hide,
  onDownloadResults,
  onClose,
}) => {
  const deployAccess = useOperationAccess('metadata.deploy');

  const [grantOnly, setGrantOnly] = useState(false);
  const [includeRelated, setIncludeRelated] = useState(false);
  const [applying, setApplying] = useState(false);
  const [stopping, setStopping] = useState(false);
  const stopRequested = useRef(false);
  const [progress, setProgress] = useState<ApplyPermissionDifferencesProgress | null>(null);
  const [report, setReport] = useState<PermissionApplyReport | null>(null);
  /** Set when the checks before the first write failed, so nothing was changed and it is safe to try again */
  const [notStartedError, setNotStartedError] = useState<string | null>(null);

  const targetIsProduction = getOrgType(targetOrg) === 'Production';

  /** What limiting the selection to what it grants leaves out. There is no such choice when that would leave nothing. */
  const grantOnlyOption = useMemo(() => {
    const revokeCount = selectedRows.filter(({ direction }) => direction === 'revoke').length;
    const mixedCount = selectedRows.filter(({ direction }) => direction === 'mixed').length;
    return (revokeCount || mixedCount) && revokeCount < selectedRows.length ? { revokeCount, mixedCount } : null;
  }, [selectedRows]);

  const { rows, chosenRows, relatedChanges } = useMemo(() => {
    const chosen = grantOnly ? getGrantOnlyRows(selectedRows) : selectedRows;
    const related = getRelatedChanges(chosen, differences);
    return {
      chosenRows: chosen,
      relatedChanges: related,
      rows: includeRelated ? [...chosen, ...related.map(({ row }) => row)] : chosen,
    };
  }, [selectedRows, differences, grantOnly, includeRelated]);

  const hasRelatedChanges = includeRelated && relatedChanges.length > 0;
  const hiddenRowCount = useMemo(() => chosenRows.filter(({ id }) => hiddenRowIds.has(id)).length, [chosenRows, hiddenRowIds]);
  const hasFieldWithoutObjectCheck =
    !objectPermissionsCompared && chosenRows.some(({ category, direction }) => category === 'field' && direction !== 'revoke');

  const review = useMemo(() => getPermissionChangeReview(rows), [rows]);
  const changeColumns = useMemo(() => getChangeColumns(hasRelatedChanges), [hasRelatedChanges]);

  const changeTableRows = useMemo(() => {
    const requiredByRowId = new Map(relatedChanges.map(({ row, requiredBy }) => [row.id, requiredBy]));
    return DIRECTION_REVIEW_ORDER.flatMap((direction) =>
      rows
        .filter((row) => row.direction === direction)
        .map((row): ChangeTableRow => ({
          id: row.id,
          effect: DIRECTION_LABELS[direction],
          direction,
          parentName: getTargetParentName(row),
          type: getPermissionTypeLabel(row),
          permission: getPermissionItemLabel(row),
          change: row.changeDisplay,
          before: row.targetDisplay,
          after: formatPermissionValue(row),
          requiredBy: requiredByRowId.get(row.id) || '',
          apiName: row.itemName,
        })),
    );
  }, [rows, relatedChanges]);

  const isRevoking = review.directions.revoke + review.directions.mixed > 0;
  const revokesOwnAccess = useMemo(
    () => rows.some(({ direction, targetParentId }) => direction !== 'grant' && ownAccess.parentIds.has(targetParentId)),
    [rows, ownAccess],
  );
  const isCheckingOwnAccess = isRevoking && ownAccess.status === 'loading';

  const parentsLabel = useMemo(() => {
    if (review.parents.length === 1) {
      return review.parents[0].label;
    }
    const profileCount = review.parents.filter(({ type }) => type === 'Profile').length;
    const permissionSetCount = review.parents.length - profileCount;
    return [
      profileCount ? getCountLabel(profileCount, 'profile') : null,
      permissionSetCount ? getCountLabel(permissionSetCount, 'permission set') : null,
    ]
      .filter(Boolean)
      .join(' and ');
  }, [review.parents]);

  const directionsLabel = [
    review.directions.revoke ? `${formatNumber(review.directions.revoke)} only revoke` : null,
    review.directions.mixed ? `${formatNumber(review.directions.mixed)} grant and revoke` : null,
    review.directions.grant ? `${formatNumber(review.directions.grant)} only grant` : null,
  ]
    .filter(Boolean)
    .join(', ');

  const problems = useMemo<ProblemTableRow[]>(() => {
    if (!report) {
      return [];
    }
    return report.rows.flatMap((row) => {
      const result = report.results.get(row.id);
      if (!result || isSuccessfulOutcome(result.outcome)) {
        return [];
      }
      return [
        {
          id: row.id,
          outcome: PERMISSION_APPLY_OUTCOME_LABELS[result.outcome],
          parentName: getTargetParentName(row),
          type: getPermissionTypeLabel(row),
          permission: getPermissionItemLabel(row),
          reason: result.message || 'Unknown error',
        },
      ];
    });
  }, [report]);

  const reportSummary = useMemo(() => (report ? getApplyReportSummary(report, targetOrg.label) : null), [report, targetOrg.label]);

  const progressPercent = progress && progress.total > 0 ? Math.min(100, Math.floor((progress.processed / progress.total) * 100)) : 0;
  const isVerifying = progress?.phase === 'verifying';

  let modalHeader = 'Review Changes';
  if (reportSummary) {
    modalHeader = reportSummary.title;
  } else if (applying) {
    modalHeader = 'Applying Changes';
  }

  async function handleApply() {
    const startedAt = new Date();
    stopRequested.current = false;
    setStopping(false);
    setNotStartedError(null);
    setProgress(null);
    setApplying(true);
    try {
      const applied = await applyPermissionDifferences(targetOrg, rows, {
        onProgress: setProgress,
        shouldStop: () => stopRequested.current,
      });
      setReport({ ...applied, startedAt, finishedAt: new Date(), fatalError: null });
    } catch (ex) {
      if (ex instanceof PermissionApplyNotStartedError) {
        setNotStartedError(ex.message);
        return;
      }
      // Rejected records are reported per row, so this is something unexpected. Some changes may have been made already,
      // which is why a report without results still marks the comparison as out of date on close.
      logger.error('[PERMISSION COMPARISON] apply failed', ex);
      setReport({ rows, results: new Map(), verification: 'failed', startedAt, finishedAt: new Date(), fatalError: getErrorMessage(ex) });
    } finally {
      setApplying(false);
    }
  }

  function handleStop() {
    stopRequested.current = true;
    setStopping(true);
  }

  function handleClose() {
    onClose(report || undefined);
  }

  function renderFooter() {
    if (report) {
      return (
        <>
          <button type="button" className="slds-button slds-button_neutral" onClick={() => onDownloadResults(report)}>
            Download Results
          </button>
          <button type="button" className="slds-button slds-button_brand slds-m-left_x-small" onClick={handleClose}>
            Close and Recheck Target
          </button>
        </>
      );
    }
    if (applying) {
      const stopLabel = stopping ? 'Stopping...' : 'Stop After Current Request';
      return (
        <button type="button" className="slds-button slds-button_neutral" disabled={stopping || isVerifying} onClick={handleStop}>
          {isVerifying ? 'Verifying...' : stopLabel}
        </button>
      );
    }
    return (
      <>
        <button type="button" className="slds-button slds-button_neutral" onClick={handleClose}>
          Cancel
        </button>
        <Tooltip
          content={
            deployAccess.deniedReason ??
            (isCheckingOwnAccess ? `Checking whether these changes affect ${targetOrg.username}, the user you are connected with` : null)
          }
        >
          <button
            type="button"
            className="slds-button slds-button_brand slds-m-left_x-small"
            disabled={!rows.length || !deployAccess.allowed || isCheckingOwnAccess}
            title={`Apply to ${targetOrg.label}`}
            onClick={handleApply}
          >
            Apply {getCountLabel(rows.length, 'Change')} to&nbsp;
            <span
              className="slds-truncate"
              css={css`
                max-width: 20rem;
              `}
            >
              {targetOrg.label}
            </span>
          </button>
        </Tooltip>
      </>
    );
  }

  const reviewWarnings = [
    targetIsProduction && (
      <li key="production">{targetOrg.label} is a production org. These changes take effect for its users immediately.</li>
    ),
    isRevoking && (
      <li key="undo">Some of these changes take access away. Jetstream cannot undo them, so download the results afterwards.</li>
    ),
    revokesOwnAccess && (
      <li key="own-access">
        This may reduce the access of {targetOrg.username}, the user you are connected with. You could lose the access needed to reverse it.
      </li>
    ),
    isRevoking && ownAccess.status === 'error' && (
      <li key="own-access-unknown">
        Jetstream could not check whether this affects the access of {targetOrg.username}, the user you are connected with.
      </li>
    ),
    review.highRiskGrants.length > 0 && (
      <li key="high-risk">
        These grant broad access:
        <ul
          className="slds-list_dotted"
          css={css`
            max-height: 8rem;
            overflow-y: auto;
          `}
        >
          {review.highRiskGrants.map(({ id, permission, parentName }) => (
            <li key={id}>
              <strong>{permission}</strong> for {parentName}
            </li>
          ))}
        </ul>
      </li>
    ),
  ].filter(Boolean);

  return (
    <Modal
      header={modalHeader}
      tagline={<OrgDirection sourceOrg={sourceOrg} targetOrg={targetOrg} description="to" />}
      size="lg"
      closeDisabled={applying}
      closeOnBackdropClick={false}
      closeOnEsc={!applying}
      hide={hide}
      footer={renderFooter()}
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
        {!applying && !report && (
          <>
            {notStartedError && (
              <ScopedNotification theme="error" className="slds-m-bottom_small">
                Nothing was changed. {targetOrg.label} could not be checked before applying. {notStartedError}
              </ScopedNotification>
            )}
            {reviewWarnings.length > 0 && (
              <ScopedNotification theme="warning" className="slds-m-bottom_small">
                <ul className={reviewWarnings.length > 1 ? 'slds-list_dotted' : undefined}>{reviewWarnings}</ul>
              </ScopedNotification>
            )}
            {grantOnlyOption && (
              <Checkbox
                id="permission-comparison-grant-only"
                className="slds-m-bottom_x-small"
                checked={grantOnly}
                label="Only grant access, do not revoke anything"
                helpText={
                  grantOnly
                    ? [
                        grantOnlyOption.revokeCount
                          ? `Left out because they only revoke: ${formatNumber(grantOnlyOption.revokeCount)}.`
                          : null,
                        grantOnlyOption.mixedCount ? `Limited to what they grant: ${formatNumber(grantOnlyOption.mixedCount)}.` : null,
                        'Access the target keeps is still listed as a difference afterwards.',
                      ]
                        .filter(Boolean)
                        .join(' ')
                    : null
                }
                onChange={setGrantOnly}
              />
            )}
            {relatedChanges.length > 0 && (
              <Checkbox
                id="permission-comparison-include-related"
                className="slds-m-bottom_x-small"
                checked={includeRelated}
                label={`Also apply ${getCountLabel(relatedChanges.length, 'change')} that the selected ones depend on`}
                labelHelp="Salesforce rejects some system permissions unless the ones they depend on change too, and field access has no effect without read access to the object. Only read access is added to an object."
                helpText={
                  <ul>
                    {relatedChanges.slice(0, MAX_LISTED_RELATED_CHANGES).map(({ row, requiredBy }) => (
                      <li key={row.id}>
                        {getPermissionItemLabel(row)}: {row.changeDisplay} for {getTargetParentName(row)}, needed for {requiredBy}
                      </li>
                    ))}
                    {relatedChanges.length > MAX_LISTED_RELATED_CHANGES && (
                      <li>
                        and {formatNumber(relatedChanges.length - MAX_LISTED_RELATED_CHANGES)} more, listed below once this is checked
                      </li>
                    )}
                  </ul>
                }
                onChange={setIncludeRelated}
              />
            )}
            {hasFieldWithoutObjectCheck && (
              <p className="slds-text-color_weak slds-m-bottom_x-small">
                Object permissions were not compared. Field access has no effect without read access to the object.
              </p>
            )}
            <p>
              <strong>{getCountLabel(rows.length, 'change')}</strong> to <strong>{parentsLabel}</strong> in{' '}
              <strong>{targetOrg.label}</strong> ({targetOrg.username}): {directionsLabel}. Nothing is changed in {sourceOrg.label}.
            </p>
            {hiddenRowCount > 0 && (
              <p>
                <strong>{formatNumber(hiddenRowCount)}</strong> of them {hiddenRowCount === 1 ? 'is' : 'are'} hidden by the filters on the
                page.
              </p>
            )}
            <div
              className="slds-m-top_small"
              css={css`
                height: 35vh;
                min-height: 220px;
              `}
            >
              <DataTable
                aria-label="Changes to apply"
                columns={changeColumns}
                data={changeTableRows}
                getRowKey={getTableRowKey}
                rowHeight={getChangeRowHeight}
              />
            </div>
          </>
        )}
        {!applying && report && reportSummary && (
          <>
            <ScopedNotification theme={reportSummary.theme} className="slds-m-bottom_small">
              {reportSummary.message}
            </ScopedNotification>
            {problems.length > 0 && (
              <div
                css={css`
                  height: 40vh;
                  min-height: 220px;
                `}
              >
                <DataTable
                  aria-label="Permission changes that were not applied"
                  columns={PROBLEM_COLUMNS}
                  data={problems}
                  getRowKey={getTableRowKey}
                  rowHeight={getProblemRowHeight}
                />
              </div>
            )}
            <p className="slds-text-color_weak slds-m-top_small">
              Jetstream cannot undo changes. Download the results to keep a record of the access before and after each one.
            </p>
          </>
        )}
      </div>
    </Modal>
  );
};
