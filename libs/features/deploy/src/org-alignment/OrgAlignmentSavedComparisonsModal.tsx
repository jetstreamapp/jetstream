import { css } from '@emotion/react';
import { formatNumber } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { OrgAlignmentSavedComparison, SalesforceOrgUi } from '@jetstream/types';
import {
  Badge,
  ConfirmationModalPromise,
  DisabledReasonButton,
  EmptyState,
  Grid,
  Icon,
  Input,
  Modal,
  ScopedNotification,
  Textarea,
} from '@jetstream/ui';
import { OrgLabelBadge } from '@jetstream/ui-core';
import { formatDistanceToNow } from 'date-fns/formatDistanceToNow';
import { FunctionComponent, useState } from 'react';
import { getDistinctOrgLabels, isSameSalesforceOrg } from './orgAlignmentUtils';

export interface OrgAlignmentSavedComparisonsModalProps {
  mode: 'BROWSE' | 'SAVE';
  savedComparisons: OrgAlignmentSavedComparison[];
  orgsById: Record<string, SalesforceOrgUi>;
  activeSavedKey: string | null;
  currentSourceOrg: SalesforceOrgUi | null;
  currentTargetOrg: SalesforceOrgUi | null;
  /** Why a saved comparison cannot be run right now, e.g. another comparison is in progress */
  rerunDisabledReason?: string | null;
  onSave: (payload: { key?: string; name: string; description?: string }) => Promise<void>;
  onLoad: (comparison: OrgAlignmentSavedComparison, autoRun: boolean) => void;
  onDelete: (key: string) => Promise<void>;
  onClose: () => void;
}

export const OrgAlignmentSavedComparisonsModal: FunctionComponent<OrgAlignmentSavedComparisonsModalProps> = ({
  mode,
  savedComparisons,
  orgsById,
  activeSavedKey,
  currentSourceOrg,
  currentTargetOrg,
  rerunDisabledReason,
  onSave,
  onLoad,
  onDelete,
  onClose,
}) => {
  const activeSaved = savedComparisons.find(({ key }) => key === activeSavedKey);
  const defaultName =
    activeSaved?.name ||
    (currentSourceOrg && currentTargetOrg ? `${currentSourceOrg.label} vs ${currentTargetOrg.label}` : 'Org Comparison');

  const [name, setName] = useState(defaultName);
  const [description, setDescription] = useState(activeSaved?.description || '');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const isUpdatingExisting = Boolean(activeSaved);

  async function handleSave(key: string | undefined) {
    if (!name.trim()) {
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      await onSave({ key, name: name.trim(), description: description.trim() || undefined });
      onClose();
    } catch (ex) {
      setSaveError(getErrorMessage(ex));
    } finally {
      setSaving(false);
    }
  }

  function handleSaveSubmit(event: React.FormEvent) {
    event.preventDefault();
    handleSave(activeSaved?.key);
  }

  async function handleDelete({ key, name: comparisonName }: OrgAlignmentSavedComparison) {
    const confirmed = await ConfirmationModalPromise({
      header: 'Delete saved comparison?',
      content: `"${comparisonName}" will be deleted. This cannot be undone.`,
      confirm: 'Delete',
    });
    if (confirmed) {
      await onDelete(key);
    }
  }

  if (mode === 'SAVE') {
    return (
      <Modal
        header={isUpdatingExisting ? 'Update Saved Comparison' : 'Save Comparison'}
        tagline="Saves the orgs, metadata types and options on this device. The results are not saved, export a report to keep them."
        size="sm"
        footer={
          <Grid align="end">
            <button type="button" className="slds-button slds-button_neutral" onClick={onClose}>
              Cancel
            </button>
            {isUpdatingExisting && (
              <button
                type="button"
                className="slds-button slds-button_neutral"
                disabled={!name.trim() || saving}
                onClick={() => handleSave(undefined)}
              >
                Save as New
              </button>
            )}
            <button
              type="submit"
              form="org-alignment-save-form"
              className="slds-button slds-button_brand"
              disabled={!name.trim() || saving}
            >
              {isUpdatingExisting ? 'Update Comparison' : 'Save Comparison'}
            </button>
          </Grid>
        }
        onClose={onClose}
      >
        <form id="org-alignment-save-form" onSubmit={handleSaveSubmit}>
          {saveError && (
            <ScopedNotification theme="error" className="slds-m-bottom_small">
              {saveError}
            </ScopedNotification>
          )}
          <Input id="org-alignment-save-name" label="Comparison Name" isRequired className="slds-m-bottom_small">
            <input
              id="org-alignment-save-name"
              type="text"
              className="slds-input"
              maxLength={120}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g. UAT vs Production (Core Metadata)"
            />
          </Input>
          <Textarea id="org-alignment-save-description" label="Notes (optional)">
            <textarea
              id="org-alignment-save-description"
              className="slds-textarea"
              rows={3}
              maxLength={250}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="e.g. Weekly check before a release"
            />
          </Textarea>
        </form>
      </Modal>
    );
  }

  return (
    <Modal
      header={`Saved Comparisons (${formatNumber(savedComparisons.length)})`}
      tagline="Comparisons saved on this device."
      size="md"
      footer={
        <Grid align="end">
          <button type="button" className="slds-button slds-button_neutral" onClick={onClose}>
            Close
          </button>
        </Grid>
      }
      onClose={onClose}
    >
      {savedComparisons.length === 0 ? (
        <EmptyState
          headline="No saved comparisons yet"
          subHeading="Choose two orgs and save the comparison to run it again later, for example before each release."
        />
      ) : (
        <div
          className="slds-scrollable_y"
          css={css`
            max-height: 55vh;
          `}
        >
          <ul className="slds-has-dividers_bottom-space">
            {savedComparisons.map((comparison) => {
              const sourceOrg = orgsById[comparison.sourceOrgId];
              const targetOrg = orgsById[comparison.targetOrgId];
              const missingOrg = !sourceOrg || !targetOrg;
              const sameOrg = !missingOrg && isSameSalesforceOrg(sourceOrg, targetOrg);
              const comparisonLabels = getDistinctOrgLabels(
                sourceOrg ?? { label: comparison.sourceOrgLabel },
                targetOrg ?? { label: comparison.targetOrgLabel },
              );
              let compareDisabledReason = rerunDisabledReason;
              if (missingOrg) {
                compareDisabledReason = 'Load the settings and choose another org, or reconnect the missing one';
              } else if (sameOrg) {
                compareDisabledReason = 'Both connections lead to the same Salesforce org';
              }
              const isActive = comparison.key === activeSavedKey;

              return (
                <li key={comparison.key} className="slds-item slds-p-vertical_small">
                  <Grid align="spread" verticalAlign="start" wrap>
                    <div className="slds-grow slds-m-right_small">
                      <Grid verticalAlign="center" className="slds-m-bottom_xx-small">
                        <strong className="slds-text-heading_small">{comparison.name}</strong>
                        {isActive && (
                          <Badge type="inverse" className="slds-m-left_x-small">
                            Loaded
                          </Badge>
                        )}
                      </Grid>
                      {comparison.description && (
                        <div className="slds-text-body_small slds-text-color_weak slds-m-bottom_xx-small">{comparison.description}</div>
                      )}
                      <div className="slds-grid slds-grid_vertical-align-center slds-wrap slds-m-bottom_xx-small">
                        {sourceOrg ? (
                          <OrgLabelBadge org={sourceOrg} />
                        ) : (
                          <Badge type="warning">{comparison.sourceOrgLabel} (disconnected)</Badge>
                        )}
                        <Icon
                          type="utility"
                          icon="switch"
                          className="slds-icon slds-icon-text-default slds-icon_xx-small slds-m-horizontal_xx-small"
                          omitContainer
                        />
                        {targetOrg ? (
                          <OrgLabelBadge org={targetOrg} />
                        ) : (
                          <Badge type="warning">{comparison.targetOrgLabel} (disconnected)</Badge>
                        )}
                      </div>
                      <div className="slds-text-body_small slds-text-color_weak">
                        Scope:{' '}
                        {comparison.selectionMode === 'common'
                          ? 'Common types'
                          : comparison.selectionMode === 'all'
                            ? 'All comparable types'
                            : `${formatNumber(comparison.selectedMetadataTypes.length)} custom ${comparison.selectedMetadataTypes.length === 1 ? 'type' : 'types'}`}
                        {comparison.lastRunAt && (
                          <span>, last run {formatDistanceToNow(new Date(comparison.lastRunAt), { addSuffix: true })}</span>
                        )}
                      </div>
                      {comparison.lastRunSummary && (
                        <div className="slds-m-top_xx-small">
                          <Badge type="warning" className="slds-m-right_xx-small">
                            {formatNumber(comparison.lastRunSummary.different)} different
                          </Badge>
                          <Badge type="light" className="slds-m-right_xx-small">
                            {formatNumber(comparison.lastRunSummary.onlyInSource)} only in {comparisonLabels.source}
                          </Badge>
                          <Badge type="light" className="slds-m-right_xx-small">
                            {formatNumber(comparison.lastRunSummary.onlyInTarget)} only in {comparisonLabels.target}
                          </Badge>
                          <Badge type="success">{formatNumber(comparison.lastRunSummary.same)} same</Badge>
                          {!!comparison.lastRunSummary.incompleteTypes && (
                            <Badge type="error" className="slds-m-left_xx-small">
                              {formatNumber(comparison.lastRunSummary.incompleteTypes)}{' '}
                              {comparison.lastRunSummary.incompleteTypes === 1 ? 'type' : 'types'} failed or canceled
                            </Badge>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="slds-grid slds-grid_vertical-align-center">
                      <DisabledReasonButton
                        className="slds-button slds-button_brand"
                        tooltipClassName="slds-m-right_xx-small"
                        disabled={Boolean(compareDisabledReason)}
                        disabledReason={compareDisabledReason}
                        onClick={() => {
                          onLoad(comparison, true);
                          onClose();
                        }}
                      >
                        Compare Now
                      </DisabledReasonButton>
                      <DisabledReasonButton
                        className="slds-button slds-button_neutral"
                        tooltipClassName="slds-m-right_xx-small"
                        disabled={Boolean(rerunDisabledReason)}
                        disabledReason={rerunDisabledReason}
                        onClick={() => {
                          onLoad(comparison, false);
                          onClose();
                        }}
                      >
                        Load Settings
                      </DisabledReasonButton>
                      <button
                        type="button"
                        className="slds-button slds-button_icon slds-button_icon-border-filled"
                        title="Delete saved comparison"
                        aria-label={`Delete ${comparison.name}`}
                        onClick={() => handleDelete(comparison)}
                      >
                        <Icon type="utility" icon="delete" className="slds-button__icon" omitContainer />
                      </button>
                    </div>
                  </Grid>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </Modal>
  );
};

export default OrgAlignmentSavedComparisonsModal;
