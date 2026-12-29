import type { HistoryGap } from '@jetstream/data-migration-engine';
import { Icon, ScopedNotification } from '@jetstream/ui';
import { useId } from 'react';
import type { AttentionItem, ContinueState } from './migration-attention';

interface MigrationAttentionProps {
  state: ContinueState;
  /** Settings cannot be changed right now. What is listed can still be opened. */
  disabled: boolean;
  onOpen: (item: AttentionItem) => void;
  onInsertRest: (historyGap: HistoryGap) => void;
  onMatchSameId: (sobject: string) => void;
  onRemoveConstant: (constant: NonNullable<AttentionItem['droppedConstant']>) => void;
  /** Left out when the selection cannot be edited */
  onEditSelection?: () => void;
  onRetryHistory: () => void;
  /** Left out when the source org is not connected */
  onReadNow?: () => void;
}

type AttentionListProps = Omit<MigrationAttentionProps, 'state'> & { items: AttentionItem[]; waitingFor: string | null };

const AttentionList = ({
  items,
  waitingFor,
  disabled,
  onOpen,
  onInsertRest,
  onMatchSameId,
  onRemoveConstant,
  onEditSelection,
  onRetryHistory,
  onReadNow,
}: AttentionListProps) => {
  const idPrefix = useId();
  return (
    <ul>
      {items.map((item, i) => {
        const { key, severity, sobject, opens, message, outcome, historyGap, offersSameId, needsNewRead, retriesHistory, readsNow } = item;
        const { droppedConstant } = item;
        const isError = severity === 'error';
        const messageId = `${idPrefix}-${i}`;
        return (
          <li key={key} className="slds-m-top_xx-small">
            <Icon
              type="utility"
              icon={severity}
              description={isError ? 'Error' : 'Warning'}
              className={`slds-icon slds-icon_xx-small slds-m-right_x-small slds-icon-text-${severity}`}
              omitContainer
            />
            <span id={messageId} className={isError ? 'slds-text-color_error' : undefined}>
              {message}
            </span>
            {outcome && (
              <span className={isError && !offersSameId ? 'slds-text-color_error' : 'slds-text-color_weak'}>
                {message.endsWith('.') ? ' ' : '. '}
                {outcome}.
              </span>
            )}
            {opens && (
              <button
                className="slds-button slds-m-left_x-small"
                aria-label={`Change: ${message}`}
                // This one opens a dialog that saves, rather than the settings
                disabled={!!droppedConstant && disabled}
                onClick={() => onOpen(item)}
              >
                {historyGap ? 'Choose a match field' : droppedConstant ? 'Choose a value' : isError ? 'Fix' : 'Change'}
              </button>
            )}
            {historyGap && (
              <button
                className="slds-button slds-m-left_x-small"
                aria-describedby={messageId}
                // The records in question can change with whatever is still going on
                disabled={disabled || !!waitingFor}
                onClick={() => onInsertRest(historyGap)}
              >
                Insert the {historyGap.missing.toLocaleString()} not migrated before
              </button>
            )}
            {offersSameId && sobject && (
              <button
                className="slds-button slds-m-left_x-small"
                aria-describedby={messageId}
                disabled={disabled}
                onClick={() => onMatchSameId(sobject)}
              >
                Match on the same record Id
              </button>
            )}
            {droppedConstant && (
              <button
                className="slds-button slds-m-left_x-small"
                aria-describedby={messageId}
                disabled={disabled}
                onClick={() => onRemoveConstant(droppedConstant)}
              >
                Remove the fixed value
              </button>
            )}
            {retriesHistory && (
              <button
                className="slds-button slds-m-left_x-small"
                aria-describedby={messageId}
                disabled={!!waitingFor}
                onClick={onRetryHistory}
              >
                Try again
              </button>
            )}
            {readsNow && onReadNow && (
              <button
                className="slds-button slds-m-left_x-small"
                aria-describedby={messageId}
                disabled={disabled || !!waitingFor}
                onClick={onReadNow}
              >
                Read them now
              </button>
            )}
            {((!opens && isError && !retriesHistory && !readsNow) || needsNewRead) && onEditSelection && (
              <button
                className="slds-button slds-m-left_x-small"
                aria-describedby={messageId}
                disabled={disabled}
                onClick={onEditSelection}
              >
                {needsNewRead ? 'Read again with Edit selection' : 'Change the selection'}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
};

/**
 * What is between the user and the review, and apart from that what is worth a look. The first part always takes at
 * least one line, so the settings below do not move each time one is saved.
 */
export const MigrationAttention = ({ state, ...listProps }: MigrationAttentionProps) => {
  const { errors, warnings, waitingFor } = state;
  return (
    <>
      {errors.length > 0 ? (
        <section className="slds-box slds-box_x-small slds-m-bottom_small" aria-label="Fix to continue" data-testid="migration-blockers">
          <h3 className="slds-text-heading_small">
            Fix to continue ({errors.length})
            {waitingFor && <span className="slds-text-color_weak slds-text-body_small slds-m-left_x-small">{waitingFor}</span>}
          </h3>
          <AttentionList items={errors} waitingFor={waitingFor} {...listProps} />
        </section>
      ) : (
        <ScopedNotification theme={waitingFor ? 'info' : 'success'} className="slds-m-bottom_small">
          {waitingFor ??
            (warnings.length ? 'Nothing to fix. Check the warnings, then continue to review.' : 'No issues found. Continue to review.')}
        </ScopedNotification>
      )}
      {warnings.length > 0 && (
        <section className="slds-box slds-box_x-small slds-m-bottom_small" aria-label="Warnings" data-testid="migration-warnings">
          <h3 className="slds-text-heading_small">Warnings ({warnings.length})</h3>
          <AttentionList items={warnings} waitingFor={waitingFor} {...listProps} />
        </section>
      )}
    </>
  );
};
