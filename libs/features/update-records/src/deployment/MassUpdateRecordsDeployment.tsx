import { BYPASS_DUPLICATE_RULES_BATCH_API_HELP_TEXT, BYPASS_DUPLICATE_RULES_LABEL } from '@jetstream/shared/constants';
import { useGoBackShortcut, useIntegerInput, usePrimaryActionShortcut } from '@jetstream/shared/ui-utils';
import { Maybe } from '@jetstream/types';
import {
  AutoFullHeightContainer,
  Checkbox,
  ConfirmationModalPromise,
  DisabledReasonButton,
  getAriaKeyshortcuts,
  getModifierKey,
  Icon,
  Input,
  KeyboardShortcut,
  Page,
  Section,
  Spinner,
  Toolbar,
  ToolbarItemActions,
  ToolbarItemGroup,
  Tooltip,
} from '@jetstream/ui';
import { DeployResults, MassUpdateRecordsDeploymentRow, MetadataRow, SkipDataHistoryCheckbox, useDeployRecords } from '@jetstream/ui-core';
import { selectedOrgState, useOperationAccess } from '@jetstream/ui/app-state';
import { useAtomValue, useSetAtom } from 'jotai';
import { useAtomCallback } from 'jotai/utils';
import isNumber from 'lodash/isNumber';
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import * as fromMassUpdateState from '../mass-update-records.state';

const HEIGHT_BUFFER = 170;
const MAX_BATCH_SIZE = 10000;

const updateDeploymentResultsState = (sobject: string, deployResults: DeployResults) => (priorRowsMap: Map<string, MetadataRow>) => {
  const rowsMap = new Map(priorRowsMap);
  const row: MetadataRow = { ...rowsMap.get(sobject), deployResults: { ...deployResults } } as MetadataRow;
  rowsMap.set(row.sobject, row);
  return rowsMap;
};

export const MassUpdateRecordsDeployment = () => {
  const navigate = useNavigate();
  const selectedOrg = useAtomValue(selectedOrgState);
  const rows = useAtomValue(fromMassUpdateState.rowsState);
  const writeAccess = useOperationAccess('records.write');
  const [loading, setLoading] = useState(false);
  const [batchSize, setBatchSize] = useState<Maybe<number>>(10000);
  const [batchSizeError, setBatchSizeError] = useState<string | null>(null);
  const batchSizeInput = useIntegerInput(batchSize, setBatchSize);
  const [serialMode, setSerialMode] = useState(false);
  const [bypassDuplicateRules, setBypassDuplicateRules] = useState(false);
  const [skipDataHistory, setSkipDataHistory] = useState(false);
  const setDeploymentState = useSetAtom(fromMassUpdateState.rowsMapState);

  const getRows = useAtomCallback(
    useCallback((get) => {
      return get(fromMassUpdateState.rowsState);
    }, []),
  );

  const handleDeployResults = useCallback(
    (sobject: string, deployResults: DeployResults) => {
      setDeploymentState(updateDeploymentResultsState(sobject, deployResults));
    },
    [setDeploymentState],
  );

  const { loadDataForRows, pollResultsUntilDone, resumePolling } = useDeployRecords(selectedOrg, handleDeployResults);

  useEffect(() => {
    if (rows.every((row) => row.deployResults.done)) {
      setLoading(false);
    }
  }, [rows]);

  async function handleDeploy() {
    // The button keeps focus through the run and re-enables when it finishes, so a stray Enter or Space
    // would otherwise update every record again. The other load flows ask before a repeat as well.
    const hasAlreadyRun = rows.some((row) => row.deployResults.done);
    if (
      hasAlreadyRun &&
      !(await ConfirmationModalPromise({
        content: 'These records have already been updated, are you sure you want to run the update again?',
      }))
    ) {
      return;
    }
    setLoading(true);
    await loadDataForRows(rows, { batchSize: batchSize ?? 10000, serialMode, bypassDuplicateRules, skipHistory: skipDataHistory });
    pollResultsUntilDone(getRows);
  }

  function handleCheckStatusAgain(row: MetadataRow) {
    setLoading(true);
    resumePolling(row, getRows);
  }

  const deployDisabled = loading || !!batchSizeError || !writeAccess.allowed;

  usePrimaryActionShortcut(handleDeploy, { disabled: deployDisabled });
  useGoBackShortcut(() => navigate('..'), { disabled: loading });

  useEffect(() => {
    if (!isNumber(batchSize) || batchSize <= 0 || batchSize > MAX_BATCH_SIZE) {
      setBatchSizeError(`The batch size must be between 1 and ${MAX_BATCH_SIZE}`);
    } else if (batchSizeError) {
      setBatchSizeError(null);
    }
  }, [batchSize, batchSizeError]);

  return (
    <Page testId="mass-update-records-deployment-page">
      <Toolbar>
        <ToolbarItemGroup>
          {loading ? (
            <button className="slds-button slds-button_neutral" disabled>
              <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
              Go Back
            </button>
          ) : (
            <Tooltip
              openDelay={500}
              content={
                <div className="slds-p-bottom_small">
                  <KeyboardShortcut inverse keys={[getModifierKey(), 'shift', 'enter']} />
                </div>
              }
            >
              <Link
                className="slds-button slds-button_neutral"
                aria-keyshortcuts={getAriaKeyshortcuts([getModifierKey(), 'shift', 'enter'])}
                to=".."
              >
                <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
                Go Back
              </Link>
            </Tooltip>
          )}
        </ToolbarItemGroup>
        <ToolbarItemActions>
          {/* Stays focusable while its own click disables it, and says why when the user cannot update or the batch size is invalid */}
          <DisabledReasonButton
            className="slds-button slds-button_brand slds-is-relative"
            aria-keyshortcuts={getAriaKeyshortcuts([getModifierKey(), 'enter'])}
            disabled={deployDisabled}
            disabledReason={writeAccess.deniedReason ?? batchSizeError}
            tooltipOpenDelay={500}
            tooltip={
              <div className="slds-p-bottom_small">
                <KeyboardShortcut inverse keys={[getModifierKey(), 'enter']} />
              </div>
            }
            onClick={() => handleDeploy()}
          >
            {loading && <Spinner size="small" />}
            Update Records
          </DisabledReasonButton>
        </ToolbarItemActions>
      </Toolbar>
      <AutoFullHeightContainer bottomBuffer={10} className="slds-p-around_small slds-scrollable_none" bufferIfNotRendered={HEIGHT_BUFFER}>
        <Section id="mass-update-deploy-options" label="Advanced Options" initialExpanded={false}>
          <div className="slds-p-around_xx-small slds-text-body_small">
            You may need to adjust these options if you are experiencing governor limits.
          </div>
          <Checkbox
            id={'serial-mode'}
            checked={serialMode}
            label={'Serial Mode'}
            labelHelp="Serial mode processes the batches one-by-one instead of parallel."
            disabled={loading}
            onChange={setSerialMode}
          />
          <Checkbox
            id={'bypass-duplicate-rules'}
            checked={bypassDuplicateRules}
            label={BYPASS_DUPLICATE_RULES_LABEL}
            labelHelp={BYPASS_DUPLICATE_RULES_BATCH_API_HELP_TEXT}
            disabled={loading}
            onChange={setBypassDuplicateRules}
          />
          <Input
            id="batch-size"
            label="Batch Size"
            isRequired={true}
            hasError={!!batchSizeError}
            errorMessageId="batch-size-error"
            errorMessage={batchSizeError}
            labelHelp="The batch size determines how many records will be modified at a time. Only change this if you are experiencing issues with Salesforce governor limits."
          >
            <input
              id="batch-size"
              className="slds-input"
              placeholder="Set batch size"
              value={batchSizeInput.inputValue}
              aria-describedby={batchSizeError ? 'batch-size-error' : undefined}
              disabled={loading}
              onChange={batchSizeInput.handleChange}
              onBlur={batchSizeInput.handleBlur}
            />
          </Input>
          <SkipDataHistoryCheckbox
            operation="update"
            className="slds-m-top_x-small"
            checked={skipDataHistory}
            disabled={loading}
            showViewLink
            onChange={setSkipDataHistory}
          />
        </Section>

        {rows.map((row) => (
          <MassUpdateRecordsDeploymentRow
            key={row.sobject}
            selectedOrg={selectedOrg}
            deployResults={row.deployResults}
            sobject={row.sobject}
            configuration={row.configuration}
            limit={row.limit}
            validationResults={row.validationResults}
            batchSize={batchSize ?? 1000}
            onCheckStatusAgain={() => handleCheckStatusAgain(row)}
          />
        ))}
      </AutoFullHeightContainer>
    </Page>
  );
};
