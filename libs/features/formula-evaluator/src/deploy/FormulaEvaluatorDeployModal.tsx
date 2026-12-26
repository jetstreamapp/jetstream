import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { useFetchPageLayouts, useProfilesAndPermSets } from '@jetstream/shared/ui-utils';
import { isCustomFieldApiName } from '@jetstream/shared/utils';
import { Field, Maybe, NullNumberBehavior, SalesforceOrgUi } from '@jetstream/types';
import {
  ariaDisabledButtonProps,
  FileDownloadModal,
  fireToast,
  Grid,
  Icon,
  Modal,
  ScopedNotification,
  Spinner,
  Tabs,
  Tooltip,
} from '@jetstream/ui';
import { ConfirmPageChange, FieldValues, fromJetstreamEvents, prepareDownloadResultsFile, useCreateFields } from '@jetstream/ui-core';
import { applicationCookieState, googleDriveAccessState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { useEffect, useState } from 'react';
import FormulaEvaluatorDeploySummary from './FormulaEvaluatorDeploySummary';
import FormulaEvaluatorFields from './FormulaEvaluatorFields';
import FormulaEvaluatorPageLayouts from './FormulaEvaluatorPageLayouts';
import FormulaEvaluatorPermissions from './FormulaEvaluatorPermissions';
import { fetchFieldDescription, getInitialFormulaField } from './formula-evaluator-deploy.utils';

type Tab = 'field' | 'permissions' | 'layouts' | 'results';

export interface FormulaEvaluatorDeployModalProps {
  selectedOrg: SalesforceOrgUi;
  sobject: string;
  selectedField?: Maybe<Field>;
  formula: string;
  numberNullBehaviorState: NullNumberBehavior;
  onClose: () => void;
}

export const FormulaEvaluatorDeployModal = ({
  selectedOrg,
  sobject,
  selectedField,
  formula,
  numberNullBehaviorState,
  onClose,
}: FormulaEvaluatorDeployModalProps) => {
  const { defaultApiVersion, serverUrl, google_apiKey, google_appId, google_clientId } = useAtomValue(applicationCookieState);
  const { hasGoogleDriveAccess, googleShowUpgradeToPro } = useAtomValue(googleDriveAccessState);
  const [sObjects] = useState([sobject]);

  const [initialField] = useState(() =>
    getInitialFormulaField({
      selectedField,
      formula,
      numberNullBehavior: numberNullBehaviorState,
      orgNamespacePrefix: selectedOrg.orgNamespacePrefix,
    }),
  );
  const [field, setField] = useState<FieldValues>(initialField.field);
  const [fieldValid, setIsFieldValid] = useState(initialField.isValid);

  const existingFieldName = selectedField && isCustomFieldApiName(selectedField.name) ? selectedField.name : null;
  const [descriptionStatus, setDescriptionStatus] = useState<'LOADING' | 'LOADED' | 'FAILED'>(existingFieldName ? 'LOADING' : 'LOADED');

  const [activeTab, setActiveTab] = useState<Tab>('field');
  const [selectedProfiles, setSelectedProfiles] = useState<string[]>([]);
  const [selectedPermissionSets, setSelectedPermissionSets] = useState<string[]>([]);

  const permissionData = useProfilesAndPermSets(selectedOrg);
  const layoutData = useFetchPageLayouts(selectedOrg, sObjects);

  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportData, setExportModalData] = useState<{
    worksheetData: Record<string, any[]>;
    headerData: Record<string, any[]>;
  } | null>(null);

  const { deployFields, prepareFields, clearResults, deployed, fatalError, fatalErrorMessage, layoutErrorMessage, loading, results } =
    useCreateFields({
      apiVersion: defaultApiVersion,
      serverUrl,
      selectedOrg,
      permissionSets: selectedPermissionSets,
      profiles: selectedProfiles,
      profilesAndPermSetsById: permissionData.profilesAndPermSetsById,
      sObjects,
    });

  useEffect(() => {
    if (!existingFieldName) {
      return;
    }
    let isActive = true;
    setDescriptionStatus('LOADING');
    fetchFieldDescription(selectedOrg, sobject, existingFieldName)
      .then((description) => {
        if (isActive) {
          setField((field) => ({ ...field, description: { ...field.description, value: description } }));
          setDescriptionStatus('LOADED');
        }
      })
      .catch((ex) => {
        logger.warn('[FORMULA][DESCRIPTION][ERROR]', ex);
        if (isActive) {
          setDescriptionStatus('FAILED');
        }
      });
    return () => {
      isActive = false;
    };
  }, [selectedOrg, sobject, existingFieldName]);

  // Items may no longer exist after a refresh
  const { profiles, permissionSets } = permissionData;
  useEffect(() => {
    if (!profiles || !permissionSets) {
      return;
    }
    const profileIds = new Set(profiles.map(({ id }) => id));
    const permissionSetIds = new Set(permissionSets.map(({ id }) => id));
    setSelectedProfiles((ids) => (ids.every((id) => profileIds.has(id)) ? ids : ids.filter((id) => profileIds.has(id))));
    setSelectedPermissionSets((ids) => (ids.every((id) => permissionSetIds.has(id)) ? ids : ids.filter((id) => permissionSetIds.has(id))));
  }, [profiles, permissionSets]);

  useEffect(() => {
    clearResults();
  }, [field, selectedProfiles, selectedPermissionSets, layoutData.selectedLayoutIds, clearResults]);

  function onFieldChange(field: FieldValues, isValid: boolean) {
    setField(field);
    setIsFieldValid(isValid);
  }

  async function handleActionClick() {
    switch (activeTab) {
      case 'field':
        setActiveTab('permissions');
        break;
      case 'permissions':
        setActiveTab('layouts');
        break;
      case 'layouts':
        setActiveTab('results');
        break;
      case 'results':
        deploy();
        break;

      default:
        break;
    }
  }

  async function deploy() {
    try {
      const prepareResults = await prepareFields([field]);
      if (!prepareResults) {
        fireToast({ type: 'error', message: 'There was an error preparing your field for deployment.' });
        return;
      }
      await deployFields(prepareResults, Array.from(layoutData.selectedLayoutIds));
    } catch {
      fireToast({ type: 'error', message: 'There was an error preparing your field for deployment.' });
    }
  }

  function downloadResults() {
    setExportModalData(prepareDownloadResultsFile(results, [field], permissionData.profilesAndPermSetsById));
    setExportModalOpen(true);
  }

  function handleDownloadResultsModalClosed() {
    setExportModalData(null);
    setExportModalOpen(false);
  }

  const actionButtonDisabled = loading || (activeTab === 'results' && (!fieldValid || descriptionStatus === 'LOADING'));

  // The lookup is empty while profiles and permission sets are being refreshed
  function getSelectedPermissionItems(ids: string[]) {
    return ids.flatMap((id) => {
      const record = permissionData.profilesAndPermSetsById[id];
      return record ? { id: record.Id, label: record.IsOwnedByProfile ? record.Profile.Name : record.Name } : [];
    });
  }

  let deployLabel = 'Next';
  if (activeTab === 'results' && results?.[0]?.state === 'SUCCESS') {
    deployLabel = 'Deploy Again';
  } else if (activeTab === 'results') {
    deployLabel = 'Deploy';
  }

  return (
    <>
      <ConfirmPageChange actionInProgress={loading} />
      {exportModalOpen && exportData && (
        <FileDownloadModal
          org={selectedOrg}
          googleIntegrationEnabled={hasGoogleDriveAccess}
          googleShowUpgradeToPro={googleShowUpgradeToPro}
          google_apiKey={google_apiKey}
          google_appId={google_appId}
          google_clientId={google_clientId}
          modalHeader="Download Results"
          data={exportData.worksheetData}
          header={exportData.headerData}
          fileNameParts={['create-fields']}
          allowedTypes={['xlsx']}
          onModalClose={handleDownloadResultsModalClosed}
          emitUploadToGoogleEvent={fromJetstreamEvents.emit}
        />
      )}
      {!exportModalOpen && (
        <Modal
          header="Save Field"
          tagline="Field will be upserted based on the Field Name."
          size="md"
          closeOnEsc={false}
          closeDisabled={loading}
          footer={
            <Grid align="spread">
              <div>
                {!loading && results?.[0]?.state === 'SUCCESS' && (
                  <button className="slds-button slds-button_neutral" onClick={() => downloadResults()} disabled={loading || !deployed}>
                    <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
                    Download Results
                  </button>
                )}
              </div>
              <div>
                <button className="slds-button slds-button_neutral" onClick={() => onClose()} disabled={loading}>
                  Close
                </button>
                {/* Stays focusable while its own click disables it — native disabled would drop focus to <body> */}
                <button
                  className="slds-button slds-button_brand"
                  {...ariaDisabledButtonProps(actionButtonDisabled, () => handleActionClick())}
                >
                  {deployLabel}
                </button>
              </div>
            </Grid>
          }
          onClose={onClose}
        >
          <div
            className="slds-is-relative"
            css={css`
              min-height: 550px;
            `}
          >
            {loading && <Spinner />}
            {fatalError && <ScopedNotification theme="error">{fatalErrorMessage || 'An unknown error occurred.'}</ScopedNotification>}
            {!loading && results?.[0]?.errorMessage && <ScopedNotification theme="error">{results[0].errorMessage}</ScopedNotification>}
            {descriptionStatus === 'FAILED' && (
              <ScopedNotification theme="warning">
                The existing field description could not be loaded. Deploying with a blank description will remove it.
              </ScopedNotification>
            )}
            {layoutErrorMessage && (
              <ScopedNotification theme="warning">{layoutErrorMessage || 'An unknown error occurred.'}</ScopedNotification>
            )}
            {!loading && results?.[0]?.flsErrorMessage && (
              <ScopedNotification theme="warning">{results[0].flsErrorMessage}</ScopedNotification>
            )}
            {!loading && results?.[0]?.state === 'SUCCESS' && (
              <ScopedNotification theme="success">
                Your field has been successfully {results?.[0].operation === 'UPSERT' ? 'updated' : 'created'}.
              </ScopedNotification>
            )}

            <Tabs
              initialActiveId={activeTab}
              contentClassname="slds-p-bottom_none"
              onChange={(value) => {
                setActiveTab(value as Tab);
              }}
              tabs={[
                {
                  id: 'field',
                  title: (
                    <Grid verticalAlign="center">
                      <span>Field</span>
                      {fieldValid ? (
                        <Tooltip content="Field is configured">
                          <Icon
                            type="utility"
                            icon="success"
                            description="Configured successfully"
                            title="Configured successfully"
                            className="slds-icon slds-icon_x-small slds-icon-text-success"
                            containerClassname="slds-icon_container slds-icon-utility-success slds-m-left_x-small"
                          />
                        </Tooltip>
                      ) : (
                        <Tooltip content="Field is not yet configured">
                          <Icon
                            type="utility"
                            icon="error"
                            className="slds-icon slds-icon-text-error slds-icon_xx-small"
                            containerClassname="slds-icon_container slds-icon-utility-error slds-m-left_x-small"
                            description="Field is not yet configured"
                          />
                        </Tooltip>
                      )}
                    </Grid>
                  ),
                  titleText: 'Field',
                  content: (
                    <FormulaEvaluatorFields
                      formula={formula}
                      field={field}
                      loading={loading || descriptionStatus === 'LOADING'}
                      onFieldChange={onFieldChange}
                    />
                  ),
                },
                {
                  id: 'permissions',
                  title: (
                    <Grid verticalAlign="center">
                      <span>Field Permissions ({selectedProfiles.length + selectedPermissionSets.length})</span>
                    </Grid>
                  ),
                  titleText: 'Field Permissions',
                  content: (
                    <FormulaEvaluatorPermissions
                      selectedOrg={selectedOrg}
                      hasError={permissionData.hasError}
                      hiddenProfileCount={permissionData.hiddenProfileCount}
                      lastRefreshed={permissionData.lastRefreshed}
                      loading={permissionData.loading}
                      isReloading={permissionData.isReloading}
                      profiles={permissionData.profiles}
                      permissionSets={permissionData.permissionSets}
                      selectedPermissionSets={selectedPermissionSets}
                      selectedProfiles={selectedProfiles}
                      fetchMetadata={permissionData.fetchMetadata}
                      onSelectedPermissionSetChange={setSelectedPermissionSets}
                      onSelectedProfileChange={setSelectedProfiles}
                    />
                  ),
                },
                {
                  id: 'layouts',
                  title: (
                    <Grid verticalAlign="center">
                      <span>Page Layouts ({layoutData.selectedLayoutIds.size})</span>
                    </Grid>
                  ),
                  titleText: 'Page Layouts',
                  content: (
                    <FormulaEvaluatorPageLayouts
                      sobjectName={sobject}
                      error={layoutData.error}
                      handleSelectLayout={layoutData.handleSelectLayout}
                      handleSelectAll={layoutData.handleSelectAll}
                      layouts={layoutData.layouts}
                      loading={layoutData.loading}
                      selectedLayoutIds={layoutData.selectedLayoutIds}
                      disabled={loading}
                    />
                  ),
                },
                {
                  id: 'results',
                  title: (
                    <Grid verticalAlign="center">
                      <span>Deploy Field</span>
                      {results?.[0]?.state === 'SUCCESS' && (
                        <Icon
                          type="utility"
                          icon="success"
                          description="Configured successfully"
                          title="Configured successfully"
                          className="slds-icon slds-icon_x-small slds-icon-text-success"
                          containerClassname="slds-icon_container slds-icon-utility-success slds-m-left_x-small"
                        />
                      )}
                      {results?.[0]?.state === 'FAILED' && (
                        <Icon
                          type="utility"
                          icon="error"
                          className="slds-icon slds-icon-text-error slds-icon_xx-small"
                          containerClassname="slds-icon_container slds-icon-utility-error slds-m-left_x-small"
                          description="Field is not yet configured"
                        />
                      )}
                    </Grid>
                  ),
                  titleText: 'Deploy Field',
                  content: (
                    <FormulaEvaluatorDeploySummary
                      selectedOrg={selectedOrg}
                      sobject={sobject}
                      field={field}
                      deployed={deployed}
                      results={results?.[0]}
                      selectedProfiles={getSelectedPermissionItems(selectedProfiles)}
                      selectedPermissionSets={getSelectedPermissionItems(selectedPermissionSets)}
                      selectedLayouts={Array.from(layoutData.selectedLayoutIds).flatMap((id) => {
                        const layout = layoutData.layoutsById[id];
                        return layout ? { id: layout.Id, label: layout.Name } : [];
                      })}
                    />
                  ),
                },
              ]}
            />
          </div>
        </Modal>
      )}
    </>
  );
};
