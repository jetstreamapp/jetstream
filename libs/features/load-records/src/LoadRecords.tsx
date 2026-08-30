import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { TITLES } from '@jetstream/shared/constants';
import { invalidateDescribeCache } from '@jetstream/shared/data';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { formatNumber, useGoBackShortcut, usePrimaryActionShortcut, useTitle } from '@jetstream/shared/ui-utils';
import { FieldWithRelatedEntities, LocalOrGoogle, Maybe, Step } from '@jetstream/types';
import {
  AutoFullHeightContainer,
  fireToast,
  getAriaKeyshortcuts,
  getModifierKey,
  Grid,
  Icon,
  KeyboardShortcut,
  Page,
  PageHeader,
  PageHeaderActions,
  PageHeaderRow,
  PageHeaderTitle,
  Spinner,
  Tooltip,
} from '@jetstream/ui';
import {
  autoMapFields,
  checkFieldsForMappingError,
  fromLoadRecordsState,
  getFieldMetadata,
  getMaxBatchSize,
  getRecommendedApiMode,
  refreshFieldMappingMetadata,
  resetFieldMapping,
  ViewDataHistoryLink,
} from '@jetstream/ui-core';
import {
  applicationCookieState,
  googleDriveAccessState,
  selectedOrgState,
  selectedOrgType,
  useCanAccessTool,
  useCanPerformOperation,
} from '@jetstream/ui/app-state';
import { recentHistoryItemsDb } from '@jetstream/ui/db';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { useResetAtom } from 'jotai/utils';
import startCase from 'lodash/startCase';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import LoadRecordsDataPreview from './components/LoadRecordsDataPreview';
import LoadRecordsProgress from './components/LoadRecordsProgress';
import LoadRecordsFieldMapping from './steps/FieldMapping';
import PerformLoad from './steps/PerformLoad';
import PerformLoadCustomMetadata from './steps/PerformLoadCustomMetadata';
import LoadRecordsSelectObjectAndFile from './steps/SelectObjectAndFile';
import { useAllowedLoadTypes } from './useAllowedLoadTypes';

const HEIGHT_BUFFER = 170;

const steps: Step[] = [
  { name: 'sobjectAndFile', label: 'Choose Object and Load File' },
  { name: 'fieldMapping', label: 'Map Fields' },
  { name: 'loadRecords', label: 'Load Data' },
];

export const LoadRecords = () => {
  useTitle(TITLES.LOAD);
  const isMounted = useRef(true);
  const [searchParams, setSearchParams] = useSearchParams();

  // Capture pre-fill params (e.g. from browser extension popover) once on mount
  const [initialObjectName] = useState(() => searchParams.get('objectName'));
  const [hasAppliedInitialObjectName, setHasAppliedInitialObjectName] = useState(false);
  const { google_apiKey, google_appId, google_clientId } = useAtomValue(applicationCookieState);
  const { hasGoogleDriveAccess, googleShowUpgradeToPro } = useAtomValue(googleDriveAccessState);
  const googleApiConfig = useMemo(
    () => ({ apiKey: google_apiKey, appId: google_appId, clientId: google_clientId }),
    [google_apiKey, google_appId, google_clientId],
  );
  const selectedOrg = useAtomValue(selectedOrgState);
  const orgType = useAtomValue(selectedOrgType);
  const [priorSelectedOrg, setPriorSelectedOrg] = useState<string | null>(null);
  const [sobjects, setSobjects] = useAtom(fromLoadRecordsState.sObjectsState);
  const [selectedSObject, setSelectedSObject] = useAtom(fromLoadRecordsState.selectedSObjectState);
  const isCustomMetadataObject = useAtomValue(fromLoadRecordsState.isCustomMetadataObject);
  const [loadType, setLoadType] = useAtom(fromLoadRecordsState.loadTypeState);
  const allowedLoadTypes = useAllowedLoadTypes();
  const canDeployMetadata = useCanPerformOperation('metadata.deploy');
  const canUseDataHistory = useCanAccessTool('data-history');
  const isLoadAllowed = isCustomMetadataObject ? canDeployMetadata : allowedLoadTypes.includes(loadType);
  const [fields, setFields] = useState<FieldWithRelatedEntities[]>([]);
  const [mappableFields, setMappableFields] = useState<FieldWithRelatedEntities[]>([]);
  const externalIdFields = useMemo(() => fields.filter((field) => field.name === 'Id' || field.externalId), [fields]);
  const [externalId, setExternalId] = useState<string>('');
  const [inputFileData, setInputFileData] = useAtom(fromLoadRecordsState.inputFileDataState);
  const [inputFileHeader, setInputFileHeader] = useAtom(fromLoadRecordsState.inputFileHeaderState);
  const [inputFilename, setInputFilename] = useAtom(fromLoadRecordsState.inputFilenameState);
  const [inputFilenameType, setInputFilenameType] = useAtom(fromLoadRecordsState.inputFilenameTypeState);
  const [inputGoogleFile, setInputGoogleFile] = useAtom(fromLoadRecordsState.inputGoogleFileState);

  const [inputZipFileData, setInputZipFileData] = useAtom(fromLoadRecordsState.inputZipFileDataState);
  const [inputZipFilename, setInputZipFilename] = useAtom(fromLoadRecordsState.inputZipFilenameState);
  const allowBinaryAttachment = useAtomValue(fromLoadRecordsState.selectAllowBinaryAttachment);
  const binaryAttachmentBodyField = useAtomValue(fromLoadRecordsState.selectBinaryAttachmentBodyField);

  // The attachment input is hidden when the object or load type does not support it, so a file chosen earlier must not apply
  const activeZipFileData = allowBinaryAttachment ? inputZipFileData : null;

  const [fieldMapping, setFieldMapping] = useAtom(fromLoadRecordsState.fieldMappingState);

  const setApiMode = useSetAtom(fromLoadRecordsState.apiModeState);
  const setBatchSize = useSetAtom(fromLoadRecordsState.batchSizeState);
  const setSerialMode = useSetAtom(fromLoadRecordsState.serialModeState);

  const [loading, setLoading] = useState<boolean>(false);
  const [loadingFields, setLoadingFields] = useState<boolean>(false);
  const [isAutoMapping, setIsAutoMapping] = useState<boolean>(false);
  /** Identifies the most recent field request so a slower response for a prior object is ignored */
  const fieldRequestIdRef = useRef(0);
  /** The user got to the field mapping, so it may include their changes. Reset when the fields are mapped automatically */
  const hasReviewedMapping = useRef(false);
  /** The fields that are about to be mapped are a newer version of the same object's fields */
  const isFieldReload = useRef(false);
  const [didPerformDataLoad, setDidPerformDataLoad] = useState<boolean>(false);

  const [currentStepIdx, setCurrentStepIdx] = useState(0);
  const currentStep = steps[currentStepIdx];
  const [currentStepText, setCurrentStepText] = useState<string>('');
  const [nextStepDisabled, setNextStepDisabled] = useState<boolean>(true);
  const [loadSummaryText, setLoadSummaryText] = useState<string>('');

  const resetLoadExistingRecordCount = useResetAtom(fromLoadRecordsState.loadExistingRecordCount);
  const resetSelectedSObjectState = useResetAtom(fromLoadRecordsState.selectedSObjectState);
  const resetLoadTypeState = useResetAtom(fromLoadRecordsState.loadTypeState);
  const resetInputFileDataState = useResetAtom(fromLoadRecordsState.inputFileDataState);
  const resetInputFileHeaderState = useResetAtom(fromLoadRecordsState.inputFileHeaderState);
  const resetInputFilenameState = useResetAtom(fromLoadRecordsState.inputFilenameState);
  const resetFieldMappingState = useResetAtom(fromLoadRecordsState.fieldMappingState);
  const resetFieldMappingTypeState = useResetAtom(fromLoadRecordsState.inputFilenameTypeState);
  const resetInputGoogleFile = useResetAtom(fromLoadRecordsState.inputGoogleFileState);
  const resetInputZipFileData = useResetAtom(fromLoadRecordsState.inputZipFileDataState);
  const resetInputZipFilename = useResetAtom(fromLoadRecordsState.inputZipFilenameState);

  const resetApiModeState = useResetAtom(fromLoadRecordsState.apiModeState);
  const resetBatchSizeState = useResetAtom(fromLoadRecordsState.batchSizeState);
  const resetInsertNullsState = useResetAtom(fromLoadRecordsState.insertNullsState);
  const resetSerialModeState = useResetAtom(fromLoadRecordsState.serialModeState);
  const resetTrialRunState = useResetAtom(fromLoadRecordsState.trialRunState);
  const resetTrialRunSizeState = useResetAtom(fromLoadRecordsState.trialRunSizeState);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (isCustomMetadataObject) {
      setLoadType('UPSERT');
      setExternalId('DeveloperName');
    }
  }, [isCustomMetadataObject, setLoadType]);

  // Limited to the first step so a profile change can never silently switch the type of a load that is ready to run
  useEffect(() => {
    if (currentStepIdx === 0 && !isCustomMetadataObject && allowedLoadTypes.length && !allowedLoadTypes.includes(loadType)) {
      setLoadType(allowedLoadTypes[0]);
      setExternalId('');
    }
  }, [allowedLoadTypes, currentStepIdx, isCustomMetadataObject, loadType, setLoadType]);

  // On file change, reset load option state
  useEffect(() => {
    const apiMode = getRecommendedApiMode(inputFileData?.length || 0, !!activeZipFileData);
    setApiMode(apiMode);
    setBatchSize(getMaxBatchSize(apiMode));
    setSerialMode(apiMode === 'BATCH');

    resetInsertNullsState();
    resetTrialRunState();
    resetTrialRunSizeState();
  }, [
    inputFileData,
    activeZipFileData,
    resetTrialRunSizeState,
    resetTrialRunState,
    resetInsertNullsState,
    setApiMode,
    setBatchSize,
    setSerialMode,
  ]);

  // reset state when user leaves page
  useEffect(() => {
    return () => {
      if (didPerformDataLoad) {
        resetSelectedSObjectState();
        resetLoadTypeState();
        resetInputFileDataState();
        resetInputFileHeaderState();
        resetInputFilenameState();
        resetFieldMappingState();
        resetFieldMappingTypeState();
        resetInputGoogleFile();
        resetInputZipFileData();
        resetInputZipFilename();
        resetApiModeState();
        resetBatchSizeState();
        resetInsertNullsState();
        resetSerialModeState();
        resetTrialRunState();
        resetTrialRunSizeState();
      }
    };
  }, [
    didPerformDataLoad,
    resetFieldMappingState,
    resetInputFileDataState,
    resetInputFileHeaderState,
    resetInputFilenameState,
    resetLoadTypeState,
    resetSelectedSObjectState,
    resetFieldMappingTypeState,
    resetInputGoogleFile,
    resetInputZipFileData,
    resetInputZipFilename,
    resetApiModeState,
    resetBatchSizeState,
    resetInsertNullsState,
    resetSerialModeState,
    resetTrialRunState,
    resetTrialRunSizeState,
  ]);

  useEffect(() => {
    if (priorSelectedOrg && selectedOrg && selectedOrg.uniqueId !== priorSelectedOrg) {
      setPriorSelectedOrg(selectedOrg.uniqueId);
      setCurrentStepIdx(0);
      resetLoadExistingRecordCount();
    } else {
      setPriorSelectedOrg(selectedOrg.uniqueId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedOrg]);

  // Pre-select object from URL param (e.g. from browser extension popover) once sobjects are loaded
  useEffect(() => {
    if (!hasAppliedInitialObjectName && initialObjectName && sobjects?.length) {
      const matchedSobject = sobjects.find((sobject) => sobject.name === initialObjectName);
      if (matchedSobject) {
        setSelectedSObject(matchedSobject);
      }
      setHasAppliedInitialObjectName(true);
      setSearchParams(
        (prev) => {
          prev.delete('objectName');
          return prev;
        },
        { replace: true },
      );
    }
  }, [hasAppliedInitialObjectName, initialObjectName, sobjects, setSelectedSObject, setSearchParams]);

  const fetchFieldMetadata = useCallback(
    async ({ isReload = false }: { isReload?: boolean } = {}) => {
      const requestId = ++fieldRequestIdRef.current;
      const isCurrentRequest = () => isMounted.current && fieldRequestIdRef.current === requestId;
      if (!selectedSObject) {
        setLoadingFields(false);
        return;
      }
      setLoadingFields(true);
      try {
        const fields = await getFieldMetadata(selectedOrg, selectedSObject.name);
        if (isCurrentRequest()) {
          isFieldReload.current = isReload;
          setFields(fields);
        }
      } catch (ex) {
        logger.warn('[LoadRecords] Failed to fetch field metadata', ex);
        if (isCurrentRequest()) {
          fireToast({ message: 'There was a problem loading fields for this object. Try again or refresh the page.', type: 'error' });
        }
      } finally {
        if (isCurrentRequest()) {
          setLoadingFields(false);
        }
      }
    },
    [selectedOrg, selectedSObject],
  );

  useEffect(() => {
    // Fields from the prior object must never be available to map against the new one
    setFields([]);
    if (selectedSObject) {
      resetLoadExistingRecordCount();
    }
    fetchFieldMetadata();
  }, [selectedSObject]);

  useEffect(() => {
    if (fields && inputFileHeader) {
      let tempFields = fields;
      if (loadType === 'INSERT') {
        tempFields = fields.filter((field) => field.name !== 'Id');
      } else if (loadType === 'DELETE' || loadType === 'HARD_DELETE') {
        tempFields = fields.filter((field) => field.name === 'Id');
      }
      setMappableFields(tempFields);
    }
  }, [fields, loadType, inputFileHeader]);

  useEffect(() => {
    // Past the first step the mapping belongs to the user. Reloading fields there is handled by the field mapping step,
    // which keeps their changes. The step is not a dependency so that going back does not discard them either.
    if (!mappableFields || !inputFileHeader || currentStepIdx !== 0) {
      setIsAutoMapping(false);
      return;
    }
    const keepMapping = isFieldReload.current && hasReviewedMapping.current;
    isFieldReload.current = false;
    if (keepMapping) {
      setIsAutoMapping(false);
      setFieldMapping((fieldMapping) =>
        checkFieldsForMappingError(refreshFieldMappingMetadata(fieldMapping, mappableFields), loadType, externalId),
      );
      return;
    }
    hasReviewedMapping.current = false;
    let isCancelled = false;
    setIsAutoMapping(true);
    autoMapFields(selectedOrg, inputFileHeader, mappableFields, binaryAttachmentBodyField, loadType, externalId)
      .catch((ex) => {
        logger.warn('[LoadRecords] Failed to automatically map fields', ex);
        return resetFieldMapping(inputFileHeader);
      })
      .then((newFieldMapping) => {
        if (!isCancelled) {
          setFieldMapping(newFieldMapping);
          setIsAutoMapping(false);
        }
      });
    return () => {
      isCancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mappableFields, inputFileHeader, loadType, setFieldMapping, binaryAttachmentBodyField, externalId, selectedOrg]);

  useEffect(() => {
    if (currentStep.name === 'fieldMapping') {
      hasReviewedMapping.current = true;
    }
  }, [currentStep]);

  useEffect(() => {
    let currStepButtonText = '';
    let isNextStepDisabled = true;
    switch (currentStep.name) {
      case 'sobjectAndFile':
        currStepButtonText = 'Continue to Map Fields';
        isNextStepDisabled =
          !selectedSObject ||
          !inputFileData ||
          !inputFileData.length ||
          !loadType ||
          (loadType === 'UPSERT' && !externalId) ||
          !isLoadAllowed ||
          loadingFields ||
          isAutoMapping;
        break;
      case 'fieldMapping':
        currStepButtonText = 'Continue to Load Records';
        // Ensure at least one field is mapped
        isNextStepDisabled = !fieldMapping || Object.values(fieldMapping).filter((field) => field.targetField).length === 0;
        // Ensure related fields are fully configured
        if (!isNextStepDisabled) {
          isNextStepDisabled = Object.values(fieldMapping).some((field) => field.mappedToLookup && !field.targetLookupField);
        }
        // Any mapping error shown on a row (duplicate target field, record Id in an upsert) has to block
        // the step — it is already surfaced in the UI and gates Save Mapping.
        if (!isNextStepDisabled) {
          isNextStepDisabled = Object.values(fieldMapping).some((field) => !!field.fieldErrorMsg);
        }
        // Ensure required fields are mapped for custom metadata objects
        if (!isNextStepDisabled && isCustomMetadataObject) {
          isNextStepDisabled =
            !fieldMapping ||
            Object.values(fieldMapping).filter((field) => field.targetField === 'DeveloperName' || field.targetField === 'Label').length !==
              2;
        }
        if (!isNextStepDisabled && loadType === 'UPSERT') {
          isNextStepDisabled = !fieldMapping || !Object.values(fieldMapping).find((field) => field.targetField === externalId);
        }
        // ensure body field for binary attachments is mapped
        if (!isNextStepDisabled && allowBinaryAttachment && inputZipFilename) {
          isNextStepDisabled = !Object.values(fieldMapping).find((field) => field.targetField === binaryAttachmentBodyField);
        }
        break;
      case 'loadRecords':
        currStepButtonText = 'No More Steps';
        isNextStepDisabled = true;
        break;
    }
    setCurrentStepText(currStepButtonText);
    setNextStepDisabled(isNextStepDisabled);
  }, [currentStep, selectedSObject, inputFileData, loadType, externalId, fieldMapping, loadingFields, isAutoMapping, isLoadAllowed]);

  useEffect(() => {
    const text: string[] = [];

    if (selectedSObject) {
      if (loadType) {
        const appendExtId = externalId ? ` (${externalId})` : '';
        text.push(`${startCase(loadType.toLowerCase())}${appendExtId}`);
      }

      text.push(`Object: ${selectedSObject.label}`);

      if (inputFileData?.length) {
        text.push(`${formatNumber(inputFileData.length)} records impacted`);
      }

      if (inputFileHeader) {
        // Counts distinct file columns rather than mapped rows, otherwise static values and additional
        // mappings push the count above the number of columns in the file
        const mappedColumns = new Set(
          Object.values(fieldMapping)
            .filter((item) => item.type === 'CSV' && item.targetField)
            .map(({ csvField }) => csvField),
        );
        text.push(`${formatNumber(mappedColumns.size)} of ${formatNumber(inputFileHeader.length)} fields mapped`);
      }
    }

    setLoadSummaryText(text.join(' • '));
  }, [selectedSObject, loadType, fieldMapping, inputFileHeader, externalId]);

  function handleFileChange(
    data: any[],
    headers: string[],
    filename: string,
    type: LocalOrGoogle,
    googleFile?: Maybe<google.picker.DocumentObject>,
  ) {
    setInputFileData(data);
    setInputFileHeader(headers);
    setInputFilename(filename);
    setInputFilenameType(type);
    setInputGoogleFile(googleFile);
  }

  function handleZipFileChange(data: ArrayBuffer, filename: string) {
    setInputZipFileData(data);
    setInputZipFilename(filename);
  }

  function handleGoBackToPrev() {
    changeStep(-1);
  }

  // Only completed steps are clickable in the progress indicator, so this is always backwards navigation
  function handleJumpToStep(stepIdx: number) {
    setCurrentStepIdx(stepIdx);
  }

  function changeStep(changeBy: number) {
    setCurrentStepIdx((priorStepIdx) => Math.min(Math.max(priorStepIdx + changeBy, 0), steps.length - 1));
    if (currentStepIdx === 0 && selectedSObject?.name) {
      recentHistoryItemsDb
        .addItemToRecentHistoryItems(selectedOrg.uniqueId, 'sobject', [selectedSObject.name])
        .catch((err) => logger.error('Error adding item to recent history items', err));
    }
  }

  // Cmd/Ctrl+Enter advances to the next step; mirrors the next-step button's disabled condition
  usePrimaryActionShortcut(() => changeStep(1), { disabled: nextStepDisabled || loading });
  // Cmd/Ctrl+Shift+Enter goes back one step; mirrors the go-back button's disabled condition
  useGoBackShortcut(handleGoBackToPrev, { disabled: currentStepIdx === 0 || loading });

  const handleIsLoading = useCallback((isLoading: boolean) => {
    setLoading(isLoading);
    setDidPerformDataLoad(true);
  }, []);

  function handleStartOver() {
    hasReviewedMapping.current = false;
    setCurrentStepIdx(0);
    resetSelectedSObjectState();
    resetLoadTypeState();
    resetInputFileDataState();
    resetInputFileHeaderState();
    resetInputFilenameState();
    resetFieldMappingTypeState();
    resetInputGoogleFile();
    resetInputZipFileData();
    resetInputZipFilename();
    resetFieldMappingState();
    setExternalId('');
    resetApiModeState();
    resetBatchSizeState();
    resetInsertNullsState();
    resetSerialModeState();
    resetTrialRunState();
    resetTrialRunSizeState();
  }

  async function handleFieldRefresh() {
    await invalidateDescribeCache(selectedOrg);
    await fetchFieldMetadata();
  }

  return (
    <Page testId="load-records-page">
      <PageHeader>
        <PageHeaderRow>
          <PageHeaderTitle icon={{ type: 'standard', icon: 'record_update' }} label="Load Records" docsPath={APP_ROUTES.LOAD.DOCS} />
          <PageHeaderActions colType="actions" buttonType="separate">
            <button
              data-testid="start-over-button"
              className="slds-button slds-button_neutral collapsible-button collapsible-button-md"
              title="Start Over"
              disabled={(currentStepIdx === 0 && !inputFileData && !selectedSObject) || loading}
              onClick={() => handleStartOver()}
            >
              <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" />
              <span>Start Over</span>
            </button>
            <Tooltip
              openDelay={500}
              content={
                <div className="slds-p-bottom_small">
                  <KeyboardShortcut inverse keys={[getModifierKey(), 'shift', 'enter']} />
                </div>
              }
            >
              <button
                data-testid="prev-step-button"
                className="slds-button slds-button_neutral"
                aria-keyshortcuts={getAriaKeyshortcuts([getModifierKey(), 'shift', 'enter'])}
                // aria-disabled (not disabled) so the button keeps focus when clicking it disables it
                // (reaching the first step) — a natively disabled element drops focus to <body>.
                aria-disabled={currentStepIdx === 0 || loading ? true : undefined}
                onClick={() => currentStepIdx !== 0 && !loading && handleGoBackToPrev()}
              >
                <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" />
                Go Back To Previous Step
              </button>
            </Tooltip>
            <Tooltip
              openDelay={500}
              content={
                <div className="slds-p-bottom_small">
                  <KeyboardShortcut inverse keys={[getModifierKey(), 'enter']} />
                </div>
              }
            >
              <button
                data-testid="next-step-button"
                className="slds-button slds-button_brand slds-is-relative"
                aria-keyshortcuts={getAriaKeyshortcuts([getModifierKey(), 'enter'])}
                // aria-disabled (not disabled) so the button keeps focus when clicking it disables it
                // (advancing to the final step) — a natively disabled element drops focus to <body>.
                aria-disabled={nextStepDisabled || loading ? true : undefined}
                onClick={() => !nextStepDisabled && !loading && changeStep(1)}
              >
                {currentStepText}
                <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" />
                {loadingFields && <Spinner size="small" />}
              </button>
            </Tooltip>
          </PageHeaderActions>
        </PageHeaderRow>
        <PageHeaderRow>
          <div
            className="slds-page-header__col-meta"
            css={css`
              min-height: 19px;
            `}
          >
            <Grid verticalAlign="center">
              {loadSummaryText && (
                <span className="slds-m-right_xx-small">
                  {loadSummaryText}
                  {canUseDataHistory && ' •'}
                </span>
              )}
              <ViewDataHistoryLink />
            </Grid>
          </div>
          <LoadRecordsProgress currentStepIdx={currentStepIdx} steps={steps} disabled={loading} onStepChange={handleJumpToStep} />
        </PageHeaderRow>
      </PageHeader>
      <AutoFullHeightContainer className="slds-p-horizontal_x-small slds-scrollable_none" bufferIfNotRendered={HEIGHT_BUFFER}>
        {currentStep.name === 'sobjectAndFile' && (
          <LoadRecordsSelectObjectAndFile
            hasGoogleDriveAccess={hasGoogleDriveAccess}
            googleShowUpgradeToPro={googleShowUpgradeToPro}
            googleApiConfig={googleApiConfig}
            selectedOrg={selectedOrg}
            sobjects={sobjects}
            selectedSObject={selectedSObject}
            isCustomMetadataObject={!!isCustomMetadataObject}
            loadType={loadType}
            externalIdFields={externalIdFields}
            loadingFields={loadingFields}
            externalId={externalId}
            inputFilename={inputFilename}
            inputFileType={inputFilenameType}
            inputGoogleFile={inputGoogleFile}
            allowBinaryAttachment={!!allowBinaryAttachment}
            binaryAttachmentBodyField={binaryAttachmentBodyField}
            inputZipFilename={inputZipFilename}
            onSobjects={setSobjects}
            onSelectedSobject={setSelectedSObject}
            onRefreshSelectedSobject={() => fetchFieldMetadata({ isReload: true })}
            onFileChange={handleFileChange}
            onZipFileChange={handleZipFileChange}
            onLoadTypeChange={setLoadType}
            onExternalIdChange={setExternalId}
          >
            <LoadRecordsDataPreview
              selectedOrg={selectedOrg}
              selectedSObject={selectedSObject}
              loadType={loadType}
              data={inputFileData}
              header={inputFileHeader}
            />
          </LoadRecordsSelectObjectAndFile>
        )}
        {currentStep.name === 'fieldMapping' && selectedSObject && inputFileHeader && inputFileData && (
          <span>
            <LoadRecordsFieldMapping
              org={selectedOrg}
              sobject={selectedSObject?.name}
              isCustomMetadataObject={!!isCustomMetadataObject}
              fields={mappableFields}
              inputHeader={inputFileHeader}
              fieldMapping={fieldMapping}
              fileData={inputFileData}
              loadType={loadType}
              externalId={externalId}
              binaryAttachmentBodyField={binaryAttachmentBodyField}
              onFieldMappingChange={setFieldMapping}
              onRefreshFields={handleFieldRefresh}
            />
          </span>
        )}
        {currentStep.name === 'loadRecords' && selectedSObject && inputFileData && (
          <span>
            {!isCustomMetadataObject ? (
              <PerformLoad
                selectedOrg={selectedOrg}
                orgType={orgType}
                selectedSObject={selectedSObject.name}
                inputFileHeader={inputFileHeader}
                loadType={loadType}
                fieldMapping={fieldMapping}
                inputFileData={inputFileData}
                inputZipFileData={activeZipFileData}
                externalId={externalId}
                onIsLoading={handleIsLoading}
              />
            ) : (
              <PerformLoadCustomMetadata
                selectedOrg={selectedOrg}
                orgType={orgType}
                selectedSObject={selectedSObject.name}
                inputFileHeader={inputFileHeader}
                fields={mappableFields}
                fieldMapping={fieldMapping}
                inputFileData={inputFileData}
                onIsLoading={handleIsLoading}
              />
            )}
          </span>
        )}
      </AutoFullHeightContainer>
    </Page>
  );
};

export default LoadRecords;
