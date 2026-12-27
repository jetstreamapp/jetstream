import type { ErrorGroup } from '@jetstream/data-migration-engine';
import { useEffect, useMemo, useState } from 'react';
import { ExpandablePanel } from './ExpandablePanel';
import { loadErrorRows, type ErrorRow, type ErrorSelection } from './migration-error-rows';
import { RECORD_STATE_LABELS } from './migration-ui-utils';
import type { FieldToFix } from './MigrationFieldFixModal';
import { MigrationGrid, type MigrationGridColumn, type MigrationGridRow } from './MigrationGrid';
import { ROWS_PER_LOAD, ShowMoreRows } from './ShowMoreRows';
import type { MigrationRunHandle } from './useMigrationRun';

const ERROR_GROUPS_SHOWN = 50;
const ALL_ERRORS: ErrorSelection = { kind: 'all' };

const ERROR_COLUMNS: MigrationGridColumn[] = [
  { key: 'object', label: 'Object', width: 150 },
  { key: 'name', label: 'Record', width: 240 },
  { key: 'state', label: 'Status', width: 190 },
  { key: 'error', label: 'Error', width: 520 },
  { key: 'code', label: 'Error code', width: 220 },
  { key: 'sourceId', label: 'Source Id', width: 180, recordIn: 'source' },
  { key: 'targetId', label: 'Target Id', width: 180, recordIn: 'target' },
];

interface MigrationRunErrorsProps {
  migration: MigrationRunHandle;
  /** Empty while the migration runs: errors are only grouped once it stops */
  groups: ErrorGroup[];
  /** Records that were not written, without the ones waiting for a decision */
  recordCount: number;
  /** Written records with a lookup that was not set */
  lookupErrorCount: number;
  canFix: boolean;
  fixDeniedReason?: string;
  onFixField: (field: FieldToFix) => void;
}

/** One section for everything that went wrong: a row per error, and the records behind it or behind all of them */
export const MigrationRunErrors = ({
  migration,
  groups,
  recordCount,
  lookupErrorCount,
  canFix,
  fixDeniedReason,
  onFixField,
}: MigrationRunErrorsProps) => {
  const { db, revision, controller, sourceOrg, targetOrg } = migration;
  const [requestedSelection, setSelection] = useState<ErrorSelection>(ALL_ERRORS);
  const [rows, setRows] = useState<ErrorRow[]>([]);
  const [rowLimit, setRowLimit] = useState(ROWS_PER_LOAD);

  const causes = groups.filter(({ isBlocked }) => !isBlocked);
  const blockedCount = groups.filter(({ isBlocked }) => isBlocked).reduce((total, { count }) => total + count, 0);
  const selectedGroup = requestedSelection.kind === 'group' ? groups.find(({ key }) => key === requestedSelection.key) : undefined;
  // An error that is gone after a retry cannot stay selected
  const isSelectionGone =
    (requestedSelection.kind === 'group' && !selectedGroup) || (requestedSelection.kind === 'blocked' && !blockedCount);
  const selection = isSelectionGone ? ALL_ERRORS : requestedSelection;
  const allCount = recordCount + lookupErrorCount;
  const total = selectedGroup?.count ?? (selection.kind === 'blocked' ? blockedCount : allCount);

  const plan = controller?.plan;
  const hasLookupErrors = lookupErrorCount > 0;

  useEffect(() => {
    if (!db || !plan) {
      return;
    }
    let cancelled = false;
    loadErrorRows(db, selection, { sobjects: plan.order, hasLookupErrors, limit: rowLimit })
      .then((loaded) => !cancelled && setRows(loaded))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [db, plan, revision, selection, hasLookupErrors, rowLimit]);

  const gridRows = useMemo(
    () =>
      rows.map(({ record, isLookupUpdate }): MigrationGridRow => {
        const cause = isLookupUpdate ? record.patchError : record.error;
        const lookups = isLookupUpdate ? `${(record.pendingPatch ?? []).join(', ')}: ` : '';
        return {
          _key: `${isLookupUpdate ? 'lookup-' : ''}${record.sourceId}`,
          object: plan?.objects[record.sobject]?.label ?? record.sobject,
          name: record.name,
          state: `${RECORD_STATE_LABELS[record.state]}${isLookupUpdate ? ', lookup not set' : ''}`,
          error: cause ? `${lookups}${cause.message}` : '',
          code: cause?.code ?? '',
          sourceId: record.sourceId,
          targetId: record.targetId ?? '',
        };
      }),
    [rows, plan],
  );

  if (!controller || !allCount) {
    return null;
  }

  function select(nextSelection: ErrorSelection) {
    setRowLimit(ROWS_PER_LOAD);
    setSelection(nextSelection);
  }

  return (
    <div data-testid="migration-errors">
      <h3 className="slds-text-heading_small slds-m-top_medium">Errors</h3>
      {causes.length > 0 && (
        <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-m-top_x-small" data-testid="migration-error-groups">
          <thead>
            <tr>
              <th scope="col" className="slds-text-align_right" style={{ width: '6rem' }}>
                Records
              </th>
              <th scope="col">Object</th>
              <th scope="col">Error</th>
              <th scope="col">Fix</th>
            </tr>
          </thead>
          <tbody>
            {causes.slice(0, ERROR_GROUPS_SHOWN).map(({ key, sobject, code, message, fields, count, isLookupUpdate }) => {
              const objectLabel = controller.plan.objects[sobject]?.label ?? sobject;
              const isSelected = selectedGroup?.key === key;
              return (
                <tr key={key} className={isSelected ? 'slds-is-selected' : undefined}>
                  <td className="slds-text-align_right">
                    <button
                      className="slds-button"
                      aria-pressed={isSelected}
                      aria-label={`Show the ${count.toLocaleString()} ${objectLabel} records with this error`}
                      onClick={() => select(isSelected ? ALL_ERRORS : { kind: 'group', key, sobject, isLookupUpdate })}
                    >
                      {count.toLocaleString()}
                    </button>
                  </td>
                  <th scope="row">{objectLabel}</th>
                  <td className="slds-cell-wrap">
                    {isLookupUpdate ? 'Lookup not set: ' : ''}
                    {message} <span className="slds-text-color_weak">{code}</span>
                  </td>
                  <td>
                    {fields.map((field) => (
                      <button
                        key={field}
                        className="slds-button"
                        disabled={!canFix}
                        title={canFix ? `Exclude ${field} or change its value` : fixDeniedReason}
                        onClick={() => onFixField({ sobject, field })}
                      >
                        Edit {field}
                      </button>
                    ))}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {causes.length > ERROR_GROUPS_SHOWN && (
        <p className="slds-text-color_weak">
          {(causes.length - ERROR_GROUPS_SHOWN).toLocaleString()} more errors are listed with the records below.
        </p>
      )}
      {blockedCount > 0 && (
        <p className="slds-m-top_x-small">
          <button
            className="slds-button"
            aria-pressed={selection.kind === 'blocked'}
            onClick={() => select(selection.kind === 'blocked' ? ALL_ERRORS : { kind: 'blocked' })}
          >
            {blockedCount.toLocaleString()} blocked
          </button>{' '}
          because a related record was not written. Fix that record first.
        </p>
      )}

      <ExpandablePanel
        testId="migration-error-records"
        title={`Records with errors (${total.toLocaleString()})`}
        description={
          selection.kind !== 'all' && (
            <>
              {selectedGroup ? selectedGroup.message : 'Blocked records'}{' '}
              <button className="slds-button" onClick={() => select(ALL_ERRORS)}>
                All ({allCount.toLocaleString()})
              </button>
            </>
          )
        }
      >
        {(expanded) => (
          <>
            <ShowMoreRows shown={rows.length} total={total} onShowMore={() => setRowLimit((limit) => limit + ROWS_PER_LOAD)} />
            <MigrationGrid
              columns={ERROR_COLUMNS}
              rows={gridRows}
              sourceOrg={sourceOrg}
              targetOrg={targetOrg}
              height={expanded ? '70vh' : 'max(22rem, 45vh)'}
            />
          </>
        )}
      </ExpandablePanel>
    </div>
  );
};
