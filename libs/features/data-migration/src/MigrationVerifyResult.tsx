import type { CompiledPlan, VerifyResult } from '@jetstream/data-migration-engine';
import type { SalesforceOrgUi } from '@jetstream/types';
import { ScopedNotification } from '@jetstream/ui';
import { useMemo } from 'react';
import { ExpandablePanel } from './ExpandablePanel';
import { MigrationGrid, toGridValue, type MigrationGridColumn, type MigrationGridRow } from './MigrationGrid';

const DIFFERENCE_COLUMNS: MigrationGridColumn[] = [
  { key: 'object', label: 'Object', width: 150 },
  { key: 'targetId', label: 'Target Id', width: 180, recordIn: 'target' },
  { key: 'result', label: 'Result', width: 160 },
  { key: 'field', label: 'Field', width: 180 },
  { key: 'expected', label: 'Written value', width: 260 },
  { key: 'actual', label: 'Current value', width: 260 },
  { key: 'name', label: 'Record', width: 220 },
  { key: 'sourceId', label: 'Source Id', width: 180, recordIn: 'source' },
];

/** Missing records first: a record that is gone matters more than a value that changed */
function toDifferenceRows({ missingRecords, mismatches }: VerifyResult, plan: CompiledPlan): MigrationGridRow[] {
  const getLabel = (sobject: string) => plan.objects[sobject]?.label ?? sobject;
  return [
    ...missingRecords.map(({ sobject, sourceId, targetId, name }) => ({
      _key: `missing-${sourceId}`,
      object: getLabel(sobject),
      targetId,
      result: 'Record missing',
      field: '',
      expected: '',
      actual: '',
      name,
      sourceId,
    })),
    ...mismatches.map(({ sobject, sourceId, targetId, field, expected, actual }) => ({
      _key: `${sourceId}-${field}`,
      object: getLabel(sobject),
      targetId: targetId ?? '',
      result: 'Value different',
      field,
      expected: toGridValue(expected),
      actual: toGridValue(actual),
      name: '',
      sourceId,
    })),
  ];
}

interface MigrationVerifyResultProps {
  result: VerifyResult;
  plan: CompiledPlan;
  sourceOrg: SalesforceOrgUi | null;
  targetOrg: SalesforceOrgUi;
  busy: boolean;
  preparingDownload: boolean;
  onVerifyAll: () => void;
  onDownload: () => void;
}

export const MigrationVerifyResult = ({
  result,
  plan,
  sourceOrg,
  targetOrg,
  busy,
  preparingDownload,
  onVerifyAll,
  onDownload,
}: MigrationVerifyResultProps) => {
  const { checked, total, missing, mismatchCount, parentsKept } = result;
  const rows = useMemo(() => toDifferenceRows(result, plan), [result, plan]);
  const differences = missing + mismatchCount;
  const isSample = checked < total;
  return (
    <div data-testid="migration-verify-result">
      <ScopedNotification theme={differences ? 'warning' : 'success'} className="slds-m-top_small">
        {checked.toLocaleString()} {isSample ? `of ${total.toLocaleString()} ` : ''}records checked in the target org.{' '}
        {differences
          ? `${missing.toLocaleString()} records missing, ${mismatchCount.toLocaleString()} values different. Different values are usually caused by automation.`
          : 'No differences found.'}
        {parentsKept > 0 &&
          ` ${parentsKept.toLocaleString()} of them are records that stay under another parent than in the source, because their parent cannot be changed.`}
      </ScopedNotification>
      {isSample && (
        <button className="slds-button slds-button_neutral slds-m-top_x-small" disabled={busy} onClick={onVerifyAll}>
          Check all records
        </button>
      )}
      {rows.length > 0 && (
        <ExpandablePanel
          testId="migration-mismatches"
          title={`Differences (${differences.toLocaleString()})`}
          description={
            <>
              {rows.length < differences && `First ${rows.length.toLocaleString()} shown. `}
              <button className="slds-button" disabled={preparingDownload} onClick={onDownload}>
                Download differences
              </button>
            </>
          }
        >
          {(expanded) => (
            <MigrationGrid
              columns={DIFFERENCE_COLUMNS}
              rows={rows}
              sourceOrg={sourceOrg}
              targetOrg={targetOrg}
              height={expanded ? '70vh' : '22rem'}
            />
          )}
        </ExpandablePanel>
      )}
    </div>
  );
};
