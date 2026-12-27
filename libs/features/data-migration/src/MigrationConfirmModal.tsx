import type { SalesforceOrgUi } from '@jetstream/types';
import { Modal, ScopedNotification } from '@jetstream/ui';
import { OrgLabelBadge } from '@jetstream/ui-core';
import { useState } from 'react';
import { getOrgLabel } from './migration-ui-utils';

const PRODUCTION_CONFIRMATION_ID = 'migration-confirm';

interface MigrationConfirmModalProps {
  targetOrg: SalesforceOrgUi;
  inserts: number;
  updates: number;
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
  inserts,
  updates,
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
  const isProduction = !targetOrg.orgIsSandbox;
  const hasWrites = inserts + updates > 0;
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
          <p>
            This inserts <strong>{inserts.toLocaleString()}</strong> and updates <strong>{updates.toLocaleString()}</strong> records in{' '}
            <OrgLabelBadge org={targetOrg} />
          </p>
          <p className="slds-m-top_x-small slds-text-color_weak">
            {pausesAfterFirstBatch ? 'The migration pauses after the first batch. It also pauses' : 'The migration pauses'} if more existing
            records would be updated.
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
          {needsDecision.toLocaleString()} records need a decision and will not be written.
          {writesOrphans ? '' : ' Their child records are blocked until then.'}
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
