import type { SalesforceOrgUi } from '@jetstream/types';
import { Modal, ScopedNotification } from '@jetstream/ui';
import { OrgLabelBadge } from '@jetstream/ui-core';
import { useState } from 'react';
import { getOrgLabel } from './migration-ui-utils';

const PRODUCTION_CONFIRMATION_ID = 'migration-confirm';

interface MigrationConfirmModalProps {
  targetOrg: SalesforceOrgUi;
  /** What the org itself said, because the stored org can be out of date */
  isProduction: boolean;
  inserts: number;
  updates: number;
  /** Records that get lookups in a second step */
  lookupUpdates: number;
  needsDecision: number;
  /** The first batch is written on its own */
  pausesAfterFirstBatch: boolean;
  /** Child records are written without the parent that is waiting */
  writesOrphans: boolean;
  isContinuing: boolean;
  /** A load that stopped before its last step may still have lookups to write */
  mayHaveLookupsToSet: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/** Typing the name is kept for production, where writing to the wrong org cannot be shrugged off */
export const MigrationConfirmModal = ({
  targetOrg,
  isProduction,
  inserts,
  updates,
  lookupUpdates,
  needsDecision,
  pausesAfterFirstBatch,
  writesOrphans,
  isContinuing,
  mayHaveLookupsToSet,
  onCancel,
  onConfirm,
}: MigrationConfirmModalProps) => {
  const [confirmation, setConfirmation] = useState('');
  const targetLabel = getOrgLabel(targetOrg);
  const writesRecords = inserts + updates > 0;
  const hasWrites = writesRecords || lookupUpdates > 0;
  const needsConfirmation = isProduction && (hasWrites || mayHaveLookupsToSet);
  const confirmed = !needsConfirmation || confirmation.trim().toLowerCase() === targetLabel.trim().toLowerCase();
  return (
    <Modal
      testId="migration-confirm-modal"
      header={!hasWrites ? 'Finish without writing' : isContinuing ? 'Continue the migration' : 'Start the migration'}
      size="sm"
      closeOnBackdropClick={false}
      onClose={onCancel}
      footer={
        <>
          <button className="slds-button slds-button_neutral" onClick={onCancel}>
            Cancel
          </button>
          <button className="slds-button slds-button_brand" disabled={!confirmed} onClick={onConfirm}>
            {hasWrites ? `Write to ${targetLabel}` : 'Finish'}
          </button>
        </>
      }
    >
      {hasWrites ? (
        <>
          {writesRecords ? (
            <p>
              This{' '}
              {inserts > 0 && (
                <>
                  inserts <strong>{inserts.toLocaleString()}</strong>{' '}
                </>
              )}
              {inserts > 0 && updates > 0 && 'and '}
              {updates > 0 && (
                <>
                  updates <strong>{updates.toLocaleString()}</strong>{' '}
                </>
              )}
              {(updates || inserts) === 1 ? 'record' : 'records'} in <OrgLabelBadge org={targetOrg} />
            </p>
          ) : (
            <p>
              This sets lookups on <strong>{lookupUpdates.toLocaleString()}</strong> {lookupUpdates === 1 ? 'record' : 'records'} in{' '}
              <OrgLabelBadge org={targetOrg} />
            </p>
          )}
          <p className="slds-m-top_x-small slds-text-color_weak">
            {pausesAfterFirstBatch ? 'The migration pauses after the first batch. It also pauses' : 'The migration pauses'} if a record is
            no longer as shown on this review.
          </p>
        </>
      ) : (
        <p>
          {mayHaveLookupsToSet
            ? 'Remaining lookups will be set. No other records will be written.'
            : 'No records will be inserted or updated.'}
        </p>
      )}
      {needsDecision > 0 && (
        <ScopedNotification theme="warning" className="slds-m-top_small">
          {needsDecision.toLocaleString()} {needsDecision === 1 ? 'record needs' : 'records need'} a decision and will not be written.
          {writesOrphans ? '' : ` ${needsDecision === 1 ? 'Its' : 'Their'} child records are blocked until then.`}
        </ScopedNotification>
      )}
      {needsConfirmation && (
        <div className="slds-m-top_small">
          <label className="slds-form-element__label" htmlFor={PRODUCTION_CONFIRMATION_ID}>
            This is a production org. Type its name, <strong>{targetLabel}</strong>, to confirm.
          </label>
          <input
            id={PRODUCTION_CONFIRMATION_ID}
            className="slds-input"
            placeholder={targetLabel}
            value={confirmation}
            autoComplete="off"
            onChange={(event) => setConfirmation(event.target.value)}
          />
        </div>
      )}
    </Modal>
  );
};
