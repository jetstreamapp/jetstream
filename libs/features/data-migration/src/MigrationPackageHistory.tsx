import type { CompiledPlan, LedgerRun, ObjectSettings } from '@jetstream/data-migration-engine';
import { canCreate, canUpdate } from '@jetstream/data-migration-engine';
import { ScopedNotification } from '@jetstream/ui';

interface MigrationPackageHistoryProps {
  /** Missing for migrations that did not come from a package */
  history: LedgerRun['packageHistory'];
  plan: CompiledPlan;
  /** Left out where the settings are on the same screen */
  onOpenSettings?: (sobject: string) => void;
}

interface Outcome {
  text: string;
  isDuplicate: boolean;
}

/** `isLinked` is for records that were only matched to existing records before. Those are not updated unless the user asks for it. */
function describeOutcome({ writeMode, matchKeys }: ObjectSettings, count: number, isLinked: boolean): Outcome {
  const records = `${count.toLocaleString()} ${count === 1 ? 'record' : 'records'}`;
  const subject = isLinked ? `${records} that only matched existing records before` : records;
  const inserted = isLinked ? 'inserted as new records' : 'inserted again';
  if (writeMode === 'create') {
    const advice = isLinked
      ? 'To use the existing records, choose another action and match on a field.'
      : 'Change the action to Upsert to update them instead.';
    return { text: `${subject} will be ${inserted}. ${advice}`, isDuplicate: true };
  }
  const usesHistory = matchKeys.some((matchKey) => matchKey.kind === 'previousRun' && !(isLinked && matchKey.writtenOnly));
  if (!usesHistory) {
    if (!canCreate(writeMode)) {
      return { text: `${subject} will not be inserted again.`, isDuplicate: false };
    }
    const hasOtherKeys = matchKeys.some(({ kind }) => kind !== 'previousRun');
    return { text: `${subject} will be ${inserted}${hasOtherKeys ? ' unless the match fields find them' : ''}.`, isDuplicate: true };
  }
  if (!canUpdate(writeMode)) {
    return { text: `${subject} will be left as they are, not inserted again.`, isDuplicate: false };
  }
  const verb = count === 1 ? 'is' : 'are';
  const compared = isLinked ? `${subject} ${verb}` : `${subject} ${count === 1 ? 'was' : 'were'} migrated before and ${verb}`;
  return { text: `${compared} compared with the target. Only differences are written.`, isDuplicate: false };
}

/** Tells the user that records of an opened package are in the target org already, and what the settings do with them */
export const MigrationPackageHistory = ({ history = {}, plan, onOpenSettings }: MigrationPackageHistoryProps) => {
  const objects = plan.order.filter((sobject) => history[sobject] && history[sobject].matched + (history[sobject].linked ?? 0) > 0);
  if (!objects.length) {
    // Objects that are not matched on anything else
    const inserted = plan.order
      .filter((sobject) => history[sobject])
      .filter((sobject) => {
        const { writeMode, matchKeys } = plan.objects[sobject].settings;
        return canCreate(writeMode) && (writeMode === 'create' || matchKeys.every(({ kind }) => kind === 'previousRun'));
      });
    if (!inserted.length) {
      return null;
    }
    const labels = inserted.map((sobject) => plan.objects[sobject].label).join(', ');
    return (
      <div data-testid="migration-package-history">
        <ScopedNotification theme="info" className="slds-m-horizontal_medium slds-m-top_small">
          <p>This device has no record of an earlier load of this package into this org.</p>
          <p>
            If it was loaded from another device or browser, these records will be created again: {labels}. To update them instead, change
            the action to Upsert and choose a match field.
          </p>
          {onOpenSettings && (
            <button className="slds-button" onClick={() => onOpenSettings(inserted[0])}>
              Choose a match field for {plan.objects[inserted[0]].label}
            </button>
          )}
        </ScopedNotification>
      </div>
    );
  }
  const outcomes = objects.flatMap((sobject) => {
    const { label, settings } = plan.objects[sobject];
    const { matched, linked = 0 } = history[sobject];
    return [
      ...(matched ? [{ key: sobject, label, ...describeOutcome(settings, matched, false) }] : []),
      ...(linked ? [{ key: `${sobject}-linked`, label, ...describeOutcome(settings, linked, true) }] : []),
    ];
  });
  const unrecognized = Object.values(history).reduce((total, object) => total + object.unrecognized, 0);
  const hasDuplicates = outcomes.some(({ isDuplicate }) => isDuplicate);

  return (
    <div data-testid="migration-package-history">
      <ScopedNotification theme={hasDuplicates ? 'warning' : 'info'} className="slds-m-horizontal_medium slds-m-top_small">
        <p>Records in this package were part of an earlier migration to this org.</p>
        <ul className="slds-list_dotted">
          {outcomes.map(({ key, label, text }) => (
            <li key={key}>
              {label}: {text}
            </li>
          ))}
        </ul>
        {unrecognized > 0 && (
          <p>
            {unrecognized === 1
              ? '1 row was added by hand and cannot be recognized. It may be inserted again.'
              : `${unrecognized.toLocaleString()} rows were added by hand and cannot be recognized. They may be inserted again.`}
          </p>
        )}
        {!hasDuplicates && <p>To insert new records instead, change the action of the object to Insert.</p>}
      </ScopedNotification>
    </div>
  );
};
