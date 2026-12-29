import type { CompiledPlan, DriftedRecord, ReviewDrift, ReviewedAction } from '@jetstream/data-migration-engine';
import type { SalesforceOrgUi } from '@jetstream/types';
import { ScopedNotification } from '@jetstream/ui';
import { useMemo } from 'react';
import { MigrationGrid, type MigrationGridColumn, type MigrationGridRow } from './MigrationGrid';

interface MigrationReviewDriftProps {
  drift: ReviewDrift;
  plan: Pick<CompiledPlan, 'objects'>;
  sourceOrg: SalesforceOrgUi | null;
  targetOrg: SalesforceOrgUi;
}

const ACTION_LABELS: Record<ReviewedAction, string> = {
  insert: 'Insert',
  update: 'Update',
  unchanged: 'No change',
  link: 'Link to existing',
  skip: 'Skip',
  blocked: 'Blocked',
  needsDecision: 'Needs decision',
};

const COLUMNS: MigrationGridColumn[] = [
  { key: 'name', label: 'Record', width: 200, recordIn: 'source', recordIdKey: 'sourceId' },
  { key: 'reviewedAction', label: 'Reviewed', width: 130 },
  { key: 'reviewedTargetId', label: 'Reviewed target record', width: 190, recordIn: 'target' },
  { key: 'nowAction', label: 'Now', width: 130 },
  { key: 'nowTargetId', label: 'Target record now', width: 190, recordIn: 'target' },
  { key: 'field', label: 'Field', width: 160 },
  { key: 'from', label: 'Current value', width: 200 },
  { key: 'to', label: 'New value', width: 200 },
];

/** One row per change that was not reviewed, like the changes on the review */
export function toDriftRows(records: DriftedRecord[]): MigrationGridRow[] {
  return records.flatMap(({ sourceId, name, reviewed, now }) => {
    const base = {
      sourceId,
      name,
      reviewedAction: reviewed ? ACTION_LABELS[reviewed.action] : 'Not reviewed',
      reviewedTargetId: reviewed?.targetId ?? '',
      nowAction: now.isMigratedAlready ? 'Already migrated' : ACTION_LABELS[now.action],
      nowTargetId: now.targetId ?? '',
    };
    const changes = now.changes.length ? now.changes : [{ field: '', from: null, to: null }];
    return changes.map(({ field, from, to }) => ({ ...base, _key: `${sourceId}-${field}`, field, from: from ?? '', to: to ?? '' }));
  });
}

/** Why the load stopped: records that would be written another way than the review showed */
export const MigrationReviewDrift = ({ drift, plan, sourceOrg, targetOrg }: MigrationReviewDriftProps) => {
  const { sobject, count, records } = drift;
  const rows = useMemo(() => toDriftRows(records), [records]);
  return (
    <section className="slds-m-bottom_small" data-testid="migration-review-drift">
      <ScopedNotification theme="warning" className="slds-m-bottom_x-small">
        <p>
          {count.toLocaleString()} {plan.objects[sobject]?.label ?? sobject} {count === 1 ? 'record is' : 'records are'} no longer as you
          approved. The changes below were not written. Other records may have changed too.
        </p>
        {records.length < count && <p>The first {records.length.toLocaleString()} are shown.</p>}
      </ScopedNotification>
      <MigrationGrid
        columns={COLUMNS}
        rows={rows}
        height={`${Math.min(rows.length * 28 + 60, 320)}px`}
        sourceOrg={sourceOrg}
        targetOrg={targetOrg}
      />
    </section>
  );
};
