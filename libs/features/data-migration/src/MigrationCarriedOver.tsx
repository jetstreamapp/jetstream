import type { LedgerRun, LostChoice, LostChoiceReason, RecordDecision } from '@jetstream/data-migration-engine';
import { ScopedNotification } from '@jetstream/ui';
import { useState } from 'react';

const SHOWN_AT_FIRST = 5;

const REASONS: Record<LostChoiceReason, string> = {
  notSelected: 'no longer in the selection',
  nowMigrated: 'now migrated as a record of its own',
  sourceOrgChanged: 'the source org changed',
  targetOrgChanged: 'the target org changed',
  matchSettingsChanged: 'match settings changed',
  targetGone: 'the target record no longer exists',
};

interface MigrationCarriedOverProps {
  run: Pick<LedgerRun, 'carriedOver' | 'extract'>;
  getObjectLabel: (sobject: string) => string;
  /** Why the records cannot be read again right now */
  disabledReason?: string;
  onReadAgain: () => void;
}

function describeDecision(decision: RecordDecision['kind'] | undefined, target: string) {
  if (decision === 'create') {
    return 'insert as a new record';
  }
  return decision === 'skip' ? 'skip' : `matched to ${target}`;
}

function describeLostChoice({ kind, name, decision, targetId = '', targetLabel, reason }: LostChoice, objectLabel: string) {
  const target = targetLabel && targetLabel !== targetId ? `${targetLabel} (${targetId})` : targetId;
  if (kind === 'fixed') {
    return `${objectLabel}: ${name ? `fixed value ${target} for ${name}` : `${target} used for lookups without a match`} – ${REASONS[reason]}`;
  }
  return `${objectLabel} ${name}: ${kind === 'lookup' ? `matched to ${target}` : describeDecision(decision, target)} – ${REASONS[reason]}`;
}

/** After the selection was edited: which records were not read again, and which choices no longer apply */
export const MigrationCarriedOver = ({ run, getObjectLabel, disabledReason, onReadAgain }: MigrationCarriedOverProps) => {
  const [showAll, setShowAll] = useState(false);
  const { carriedOver, extract } = run;
  const reused = Object.values(extract.reused ?? {}).reduce((total, count) => total + count, 0);
  if (!carriedOver || (!reused && !carriedOver.kept && !carriedOver.lostCount && !carriedOver.isPreviousMissing)) {
    return null;
  }
  const { kept, lost, lostCount, isPreviousMissing, unknownReferences = {} } = carriedOver;
  const unknownObjects = Object.entries(unknownReferences).map(
    ([sobject, count]) => `${getObjectLabel(sobject)} (${count.toLocaleString()})`,
  );
  const shown = showAll ? lost : lost.slice(0, SHOWN_AT_FIRST);
  const unlisted = lostCount - lost.length;

  return (
    <div data-testid="migration-carried-over">
      <ScopedNotification
        theme={lostCount || isPreviousMissing || unknownObjects.length ? 'warning' : 'info'}
        className="slds-m-horizontal_medium slds-m-top_small"
      >
        {reused > 0 && (
          <p>
            {reused === 1 ? '1 record' : `${reused.toLocaleString()} records`} read
            {extract.readAt ? ` on ${new Date(extract.readAt).toLocaleString()}` : ' before'} {reused === 1 ? 'is' : 'are'} reused. Later
            changes in the source org are not included.{' '}
            <button className="slds-button" disabled={!!disabledReason} title={disabledReason} onClick={onReadAgain}>
              Read everything again
            </button>
          </p>
        )}
        {unknownObjects.length > 0 && (
          <p>
            Some records look up to records that are not among the reused ones: {unknownObjects.join(', ')}. They may have been created
            since, and lookups to them can stay empty.
          </p>
        )}
        {isPreviousMissing && (
          <p>The previous version of this migration was deleted, so matches and decisions you made in it could not be kept.</p>
        )}
        {kept > 0 && (
          <p>
            {kept === 1 ? '1 match or decision you made was kept.' : `${kept.toLocaleString()} matches and decisions you made were kept.`}
          </p>
        )}
        {lostCount > 0 && (
          <>
            <p>
              {lostCount === 1 ? '1 choice you made no longer applies:' : `${lostCount.toLocaleString()} choices you made no longer apply:`}
            </p>
            <ul className="slds-list_dotted">
              {shown.map((choice, i) => (
                <li key={i}>{describeLostChoice(choice, getObjectLabel(choice.sobject))}</li>
              ))}
              {(showAll || lost.length <= SHOWN_AT_FIRST) && unlisted > 0 && <li>{unlisted.toLocaleString()} more</li>}
            </ul>
            {!showAll && lost.length > SHOWN_AT_FIRST && (
              <button className="slds-button" onClick={() => setShowAll(true)}>
                Show all {lostCount.toLocaleString()}
              </button>
            )}
          </>
        )}
      </ScopedNotification>
    </div>
  );
};
