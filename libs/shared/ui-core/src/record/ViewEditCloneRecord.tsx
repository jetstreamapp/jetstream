/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { css } from '@emotion/react';
import { getPicklistValuesForRecordAndRecordType, UiRecordForm } from '@jetstream/record-form';
import { logger } from '@jetstream/shared/client-logger';
import { SOBJECT_NAME_FIELD_MAP } from '@jetstream/shared/constants';
import { describeGlobal, describeSObject, invalidateDescribeCache, query, sobjectOperation } from '@jetstream/shared/data';
import {
  copyRecordsToClipboard,
  isErrorResponse,
  tracker,
  useNonInitialEffect,
  usePrimaryActionShortcut,
} from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import {
  AsyncJobNew,
  BulkDownloadJob,
  ChildRelationship,
  CloneEditView,
  CopyAsDataType,
  ErrorResult,
  Field,
  Maybe,
  PicklistFieldValues,
  RecordResult,
  SalesforceOrgUi,
  SalesforceRecord,
} from '@jetstream/types';
import {
  ariaDisabledButtonProps,
  AssistiveStatus,
  Breadcrumbs,
  ButtonGroupContainer,
  DownloadFromServerOpts,
  DropDown,
  getAriaKeyshortcuts,
  getModifierKey,
  Grid,
  Icon,
  Modal,
  NotSeeingRecentMetadataPopover,
  PopoverErrorButton,
  RecordDownloadModal,
  SalesforceLogin,
  Spinner,
  Tabs,
} from '@jetstream/ui';
import {
  combineRecordsForClone,
  EditFromErrors,
  handleEditFormErrorResponse,
  transformEditForm,
  validateEditForm,
} from '@jetstream/ui-core/shared';
import { applicationCookieState, googleDriveAccessState, useCanPerformOperation } from '@jetstream/ui/app-state';
import { recordSingleRecordAction, SingleRecordActionContext } from '@jetstream/ui/data-history';
import { composeQuery, getField } from '@jetstreamapp/soql-parser-js';
import { useAtomValue } from 'jotai';
import isNumber from 'lodash/isNumber';
import isObject from 'lodash/isObject';
import { Fragment, FunctionComponent, ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { MonacoEditor } from '../app/MonacoEditor';
import { fromJetstreamEvents } from '../jetstream-events';
import { ViewChildRecords } from './ViewChildRecords';
import { addRecentRecordToStorage, removeRecentRecordItem } from './record-utils';

const CHILD_RELATIONSHIP_BLOCK_LIST = new Set<string>([
  'OutgoingEmailRelations',
  'UserFieldAccessRights',
  'RecordActionHistories',
  'DocumentChecklistItemUploadedBy',
  'DocumentChecklistWho',
  'UserEntityAccessRights', // this works, but no useful fields show up
  'UserPreferences', // this works, but no useful fields show up
  'ContentDocumentLinks', // this works, but no useful fields show up
]);

const NO_FORM_ERRORS: EditFromErrors = { hasErrors: false, fieldErrors: {}, generalErrors: [] };

function getModalTitle(action: CloneEditView) {
  if (action === 'view') {
    return 'View Record';
  } else if (action === 'edit') {
    return 'Edit Record';
  } else if (action === 'clone') {
    return 'Clone Record';
  }
  return 'Create Record';
}

function getTagline(
  selectedOrg: SalesforceOrgUi,
  serverUrl: string,
  sobjectName: string,
  initialRecord?: SalesforceRecord,
  recordId?: string | null,
) {
  if (initialRecord && recordId) {
    return (
      <SalesforceLogin
        serverUrl={serverUrl}
        org={selectedOrg}
        returnUrl={`/${recordId}`}
        skipFrontDoorAuth
        iconPosition="right"
        title="View record in Salesforce"
      >
        {sobjectName} - {initialRecord[SOBJECT_NAME_FIELD_MAP[sobjectName as keyof typeof SOBJECT_NAME_FIELD_MAP] || 'Name']} - {recordId}
      </SalesforceLogin>
    );
  } else if (recordId) {
    return (
      <SalesforceLogin
        serverUrl={serverUrl}
        org={selectedOrg}
        returnUrl={`/${recordId}`}
        skipFrontDoorAuth
        iconPosition="right"
        title="View record in Salesforce"
      >
        {sobjectName} - {recordId}
      </SalesforceLogin>
    );
  }
  return sobjectName;
}

export interface ViewEditCloneRecordProps {
  selectedOrg: SalesforceOrgUi;
  apiVersion: string;
  action: CloneEditView;
  sobjectName: string;
  recordId: string | null;
  onClose: () => void;
  onChangeAction: (action: CloneEditView) => void;
  onSave: (saved: { recordId: string; sobjectName: string }) => void;
  onFetch?: (recordId: string, record: any) => void;
  onFetchError?: (recordId: string, sobjectName: string) => void;
  /**
   * Rendered inside the modal body. The modal's focus manager marks everything outside it aria-hidden,
   * so an owner's live region ("Record saved" after the post-save remount) is only read from in here.
   */
  liveRegion?: ReactNode;
}

export const ViewEditCloneRecord: FunctionComponent<ViewEditCloneRecordProps> = ({
  selectedOrg,
  apiVersion,
  action,
  sobjectName: initialSobjectName,
  recordId: initialRecordId,
  onClose,
  onChangeAction,
  onSave,
  liveRegion,
  onFetch,
  onFetchError,
}) => {
  const isMounted = useRef(true);
  // Identifies the most recent fetch, so a slower one for a record the user navigated away from is ignored
  const latestFetchIdRef = useRef(0);
  const modalBodyRef = useRef<HTMLDivElement>(null);
  // If user was ever in view mode, clicking cancel will take back to view instead of close
  const hasEverBeenInViewMode = useRef(false);
  hasEverBeenInViewMode.current = action === 'view' || hasEverBeenInViewMode.current;

  const { serverUrl, google_apiKey, google_appId, google_clientId } = useAtomValue(applicationCookieState);
  const { hasGoogleDriveAccess, googleShowUpgradeToPro } = useAtomValue(googleDriveAccessState);
  const canWriteRecords = useCanPerformOperation('records.write');

  // User can drill in to related records, this allows us to go back up the chain via Breadcrumbs
  const [recordId, setRecordId] = useState(initialRecordId);
  const [sobjectName, setSobjectName] = useState(initialSobjectName);
  const [priorRecords, setPriorRecords] = useState<{ recordId: string; sobjectName: string }[]>([]);

  const [childRelationships, setChildRelationships] = useState<ChildRelationship[]>();
  const [sobjectFields, setSobjectFields] = useState<Field[]>();
  const [picklistValues, setPicklistValues] = useState<PicklistFieldValues>();
  const [initialRecord, setInitialRecord] = useState<SalesforceRecord>();
  const [recordWithChildrenQueries, setRecordWithChildrenQueries] = useState<Record<string, Maybe<SalesforceRecord>>>({});
  const [modifiedRecord, setModifiedRecord] = useState<SalesforceRecord>({});
  const [formIsDirty, setIsFormDirty] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const saveInFlightRef = useRef(false);
  const [formErrors, setFormErrors] = useState<EditFromErrors>(NO_FORM_ERRORS);
  const [modalTitle, setModalTitle] = useState(() => getModalTitle(action));
  const [isViewAsJson, setIsViewAsJson] = useState(false);

  const [downloadModalData, setDownloadModalData] = useState<
    { open: false } | { open: true; data: SalesforceRecord; fields: string[]; subqueryFields?: Record<string, string[]> }
  >({
    open: false,
  });

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  useNonInitialEffect(() => {
    setModalTitle(getModalTitle(action));
    setIsViewAsJson(false);
    // The form is re-created with the original values, so edits from the prior action must not be left behind to be saved
    setModifiedRecord({});
    setFormErrors(NO_FORM_ERRORS);
  }, [action]);

  useNonInitialEffect(() => {
    setIsFormDirty(Object.values(modifiedRecord).filter((value) => value !== undefined).length > 0);
  }, [action, modifiedRecord]);

  const fetchMetadata = useCallback(
    async (clearCache = false) => {
      const fetchId = ++latestFetchIdRef.current;
      const isSuperseded = () => latestFetchIdRef.current !== fetchId;
      try {
        let picklistValues: PicklistFieldValues = {};
        let record: SalesforceRecord = {};

        if (clearCache) {
          await invalidateDescribeCache(selectedOrg, { sobjects: [sobjectName] });
        }

        const sobjectMetadata = await describeSObject(selectedOrg, sobjectName);
        if (isSuperseded()) {
          return;
        }
        setChildRelationships(
          sobjectMetadata.data.childRelationships.filter(
            (item) => item.relationshipName && item.childSObject && !CHILD_RELATIONSHIP_BLOCK_LIST.has(item.relationshipName),
          ),
        );

        if (action !== 'create' && recordId) {
          const response: SalesforceRecord | ErrorResult = (
            await sobjectOperation(selectedOrg, sobjectName, 'retrieve', { ids: [recordId] })
          )[0];
          if (isSuperseded()) {
            return;
          }
          if ('success' in response && !response.success) {
            setFormErrors(handleEditFormErrorResponse(response));
            setLoading(false);
            return;
          }
          record = response;
        }

        picklistValues = await getPicklistValuesForRecordAndRecordType({
          apiVersion,
          org: selectedOrg,
          sobjectMetadata: sobjectMetadata.data,
          sobjectName,
          record,
        });

        // Query all related records so that related record name can be shown in the UI
        if (recordId) {
          try {
            const { queryResults } = await query(
              selectedOrg,
              composeQuery({
                sObject: sobjectName,
                fields: sobjectMetadata.data.fields
                  .filter((field) => field.type === 'reference' && field.relationshipName && record[field.name])
                  .map((field) =>
                    getField({
                      field: 'Name',
                      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
                      relationships: [field.relationshipName!],
                    }),
                  ),
                where: {
                  left: {
                    field: 'Id',
                    operator: '=',
                    value: recordId,
                    literalType: 'STRING',
                  },
                },
              }),
            );
            record = { ...record, ...queryResults.records[0] };
          } catch (ex) {
            logger.warn('Could not fetch related records');
          }
        }

        if (isSuperseded()) {
          return;
        }

        // Update recent record history
        if ((action === 'edit' || action === 'view') && recordId) {
          addRecentRecordToStorage(
            {
              recordId,
              sobject: sobjectName,
              name: record[SOBJECT_NAME_FIELD_MAP[sobjectName as keyof typeof SOBJECT_NAME_FIELD_MAP] || 'Name'] as string,
            },
            selectedOrg.uniqueId,
          );
        }

        if (action === 'clone') {
          record.attributes = undefined;
          record.Id = undefined;
        }

        if (isMounted.current) {
          setSobjectFields(sobjectMetadata.data.fields);
          setPicklistValues(picklistValues);
          setInitialRecord(record);
          setLoading(false);
          onFetch && recordId && onFetch(recordId, record);
        }
      } catch (ex) {
        if (isMounted.current && !isSuperseded()) {
          logger.error('Error fetching metadata', ex);
          tracker.error('Error fetching record metadata', ex);
          setFormErrors({
            hasErrors: true,
            fieldErrors: {},
            generalErrors: [`Oops. There was a problem loading the record information: ${getErrorMessage(ex)}`],
          });
          setLoading(false);
          if (recordId) {
            onFetchError && onFetchError(recordId, sobjectName);
            await removeRecentRecordItem(recordId, selectedOrg.uniqueId);
          }
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [action, apiVersion, recordId, selectedOrg, sobjectName],
  );

  useEffect(() => {
    setLoading(true);
    fetchMetadata();
  }, [fetchMetadata]);

  async function handleRecordChange(record: SalesforceRecord) {
    setModifiedRecord(record);
  }

  async function handleSave(ignoreValidationErrors = false) {
    // `saving` state lags a render behind: two shortcut presses queued in the same tick would both get
    // through and, in create/clone mode, create the record twice
    if (saveInFlightRef.current) {
      return;
    }
    let record = transformEditForm(sobjectFields || [], modifiedRecord);
    const currentFormErrors = validateEditForm(sobjectFields || [], record);

    if (currentFormErrors.hasErrors) {
      setFormErrors({ hasErrors: true, fieldErrors: currentFormErrors.fieldErrors, generalErrors: [] });
      if (!ignoreValidationErrors) {
        return;
      }
    } else if (formErrors.hasErrors) {
      // reset state since there are no longer any errors
      setFormErrors({ hasErrors: false, fieldErrors: {}, generalErrors: [] });
    }

    saveInFlightRef.current = true;
    setSaving(true);

    // Identity of the Data History entry, shared by the success and thrown-error paths below.
    // `request` stays at each call site because `record` is reassigned inside the try for clone/create.
    const historyEntry = {
      org: selectedOrg,
      source: 'record-modal',
      operation: action === 'edit' ? 'edit' : action === 'clone' ? 'clone' : 'create',
      api: 'collections',
      sobjects: [sobjectName],
    } satisfies Omit<SingleRecordActionContext, 'request'>;

    try {
      let recordResponse: RecordResult;

      if (action === 'edit') {
        record.attributes = { type: sobjectName };
        record.Id = recordId;
        recordResponse = (await sobjectOperation(selectedOrg, sobjectName, 'update', { records: [record] }))[0];
      } else {
        // include all creatable fields from original record
        record = combineRecordsForClone(sobjectFields || [], initialRecord, record);
        recordResponse = (await sobjectOperation(selectedOrg, sobjectName, 'create', { records: [record] }))[0];
      }

      if (isMounted.current) {
        if (isErrorResponse(recordResponse)) {
          setFormErrors(handleEditFormErrorResponse(recordResponse));
        } else {
          // record created/updated - hand off to wrapper which re-keys this component
          // so all internal form state (modifiedRecord, formErrors, breadcrumbs) is reset
          onSave({
            recordId: action === 'edit' ? (recordId as string) : recordResponse.id,
            sobjectName,
          });
        }
      }

      // Record the modal save to Data History (success OR error result). Fire-and-forget and self-gating —
      // it never throws and never gates the UI. Written as request.json/results.json like every other
      // capture, and rolled back all-or-nothing if any part of the capture fails.
      void recordSingleRecordAction({
        ...historyEntry,
        request: record,
        outcome: { succeeded: !isErrorResponse(recordResponse), results: recordResponse },
      });
    } catch (ex) {
      if (isMounted.current) {
        setFormErrors({ hasErrors: true, fieldErrors: {}, generalErrors: ['An unknown problem has occurred.'] });
      }
      // A THROWN save (network error, expired session) is still recorded — the request may even have
      // applied server-side (e.g. a timeout), so "no record of the attempt" is the worst outcome.
      // Graceful per-record error results are captured on the success path above.
      void recordSingleRecordAction({
        ...historyEntry,
        request: record,
        outcome: { succeeded: false, results: { error: getErrorMessage(ex) }, errorMessage: getErrorMessage(ex) },
      });
    }
    saveInFlightRef.current = false;
    if (isMounted.current) {
      setSaving(false);
    }
  }

  function handleDownloadModalOpen() {
    const record = { ...initialRecord, ...recordWithChildrenQueries };
    setDownloadModalData({
      open: true,
      data: [record],
      fields: Object.keys(record).filter((field) => field !== 'attributes'),
      subqueryFields: Object.keys(record)
        .filter((field) => field !== 'attributes')
        .reduce<Record<string, string[]>>((acc, field) => {
          if (record[field] && isObject(record[field]) && Array.isArray((record[field] as any)?.records)) {
            const firstRecord = (record[field] as any)?.records?.[0] || {};
            acc[field] = Object.keys(firstRecord)
              .filter((field) => field !== 'attributes')
              .map((field) => {
                if (field === 'CreatedBy' || field === 'LastModifiedBy') {
                  return `${field}.Name`;
                }
                return field;
              });
          }
          return acc;
        }, {}),
    });
  }

  function handleDownloadModalClose(canceled?: boolean) {
    setDownloadModalData({ open: false });
  }

  // Used for Google Drive upload
  function handleDownloadFromServer(options: DownloadFromServerOpts) {
    const { fileFormat, fileName, fields, subqueryFields, includeSubquery, whichFields, recordsToInclude, googleFolder } = options;
    const jobs: AsyncJobNew<BulkDownloadJob>[] = [
      {
        type: 'BulkDownload',
        title: `Download Records`,
        org: selectedOrg,
        meta: {
          serverUrl,
          sObject: sobjectName,
          soql: '',
          isTooling: false,
          includeDeletedRecords: false,
          useBulkApi: false,
          fields,
          subqueryFields,
          records: recordsToInclude || [],
          totalRecordCount: 1,
          nextRecordsUrl: '',
          hasAllRecords: true,
          fileFormat,
          fileName,
          includeSubquery,
          googleFolder,
        },
      },
    ];
    fromJetstreamEvents.emit({ type: 'newJob', payload: jobs });
    onClose();
  }

  function handleCopyToClipboard(format: CopyAsDataType = 'excel') {
    if (!initialRecord) {
      return;
    }
    copyRecordsToClipboard(
      [initialRecord],
      format,
      Object.keys(initialRecord).filter((field) => field !== 'attributes'),
    );
  }

  /** Without this, a failed fetch would leave the prior record on screen under the id of the new one */
  function resetRecordState() {
    setInitialRecord(undefined);
    setModifiedRecord({});
    setFormErrors(NO_FORM_ERRORS);
  }

  /**
   * Drill in to related record
   * Save breadcrumb of prior record so that user can navigate back
   */
  async function viewRelatedRecord(newRecordId: string, metadata: Field) {
    // A lookup can point to the record itself (e.g. a user that created itself), which is already open
    if (newRecordId === recordId) {
      return;
    }
    try {
      const keyPrefix = newRecordId.substring(0, 3);
      const describeGlobalResults = await describeGlobal(selectedOrg);
      const sobject = describeGlobalResults.data.sobjects.find((sobject) => sobject.keyPrefix === keyPrefix);
      if (!sobject) {
        throw new Error(`Could not find sobject for record id ${newRecordId}`);
      }
      if (isMounted.current) {
        recordId && setPriorRecords((prevValue) => [...prevValue, { recordId, sobjectName }]);
        resetRecordState();
        setRecordId(newRecordId);
        setSobjectName(sobject.name);
      }
    } catch (ex) {
      if (isMounted.current) {
        setFormErrors({
          hasErrors: true,
          fieldErrors: {},
          generalErrors: ['Oops. There was a problem loading the related record information.'],
        });
      }
    }
  }

  /**
   * User clicked on breadcrumb to revert to prior record
   */
  function revertToPriorRecord(index: number) {
    try {
      const priorRecord = priorRecords[index];
      setPriorRecords((prevValue) => prevValue.filter((record, idx) => idx < index));
      // The same record can be open again further down the chain, in which case nothing would be fetched to replace what is reset
      if (priorRecord.recordId !== recordId) {
        resetRecordState();
        setRecordId(priorRecord.recordId);
        setSobjectName(priorRecord.sobjectName);
      }
    } catch (ex) {
      setFormErrors({
        hasErrors: true,
        fieldErrors: {},
        generalErrors: ['Oops. There was a problem loading the related record information.'],
      });
    }
  }

  const tabs = [
    {
      id: 'root',
      title: 'Record',
      content: (
        <UiRecordForm
          org={selectedOrg}
          action={action}
          sobjectFields={sobjectFields || []}
          picklistValues={picklistValues || {}}
          record={initialRecord}
          saveErrors={formErrors.fieldErrors}
          onChange={handleRecordChange}
          viewRelatedRecord={viewRelatedRecord}
        />
      ),
    },
  ];
  if (recordId) {
    tabs.push({
      id: 'child',
      title: 'Child Records',
      content: (
        <ViewChildRecords
          selectedOrg={selectedOrg}
          sobjectName={sobjectName}
          parentRecordId={recordId}
          childRelationships={childRelationships || []}
          initialData={recordWithChildrenQueries[recordId]}
          onChildrenData={(parentRecordId, record) =>
            setRecordWithChildrenQueries((priorData) => ({ ...priorData, [parentRecordId]: record }))
          }
        />
      ),
    });
  }

  const isSaveButtonDisabled = loading || saving || !initialRecord;

  // Enter never submits: the form is long and a stray Enter in a field must not save. Cmd/Ctrl+Enter
  // is the app-wide primary-action shortcut and is announced on the Save button.
  usePrimaryActionShortcut(() => handleSave(), {
    scope: 'dialog',
    disabled: isSaveButtonDisabled || action === 'view',
    commitFocusedField: true,
  });
  const showSaveWithErrorsButton = !isSaveButtonDisabled && formErrors.hasErrors;

  return (
    <div>
      {downloadModalData.open && (
        <RecordDownloadModal
          org={selectedOrg}
          googleIntegrationEnabled={hasGoogleDriveAccess}
          googleShowUpgradeToPro={googleShowUpgradeToPro}
          google_apiKey={google_apiKey}
          google_appId={google_appId}
          google_clientId={google_clientId}
          downloadModalOpen
          fields={downloadModalData.fields || []}
          subqueryFields={downloadModalData.subqueryFields || {}}
          records={downloadModalData.data || []}
          totalRecordCount={1}
          onModalClose={handleDownloadModalClose}
          onDownloadFromServer={handleDownloadFromServer}
        />
      )}

      {!downloadModalData.open && (
        <Modal
          header={modalTitle}
          tagline={
            <div>
              {getTagline(selectedOrg, serverUrl, sobjectName, initialRecord, recordId)}
              {!!priorRecords.length && (
                <>
                  <hr className="slds-m-vertical_small" />
                  <Breadcrumbs
                    items={priorRecords.map((item, index) => ({
                      id: `${item.sobjectName}-${item.recordId}-${index}`,
                      label: `${item.sobjectName} (${item.recordId})`,
                      metadata: index,
                    }))}
                    currentItem="Current Record"
                    onClick={(item) => isNumber(item.metadata) && revertToPriorRecord(item.metadata)}
                  />
                </>
              )}
            </div>
          }
          size="lg"
          closeDisabled={saving}
          closeOnEsc={!loading && !saving && !formIsDirty}
          className="h-100 slds-is-relative"
          footer={
            <Fragment>
              {action === 'view' && (
                // Flex with wrapping (rather than a float beside the buttons) so a narrow modal moves the actions
                // to their own row instead of squeezing the buttons until their labels wrap
                <div
                  css={css`
                    display: flex;
                    flex-wrap: wrap;
                    align-items: center;
                    justify-content: space-between;
                    gap: 0.5rem;

                    .slds-button {
                      white-space: nowrap;
                    }
                  `}
                >
                  {formErrors.hasErrors && formErrors.generalErrors.length > 0 && (
                    <span className="slds-text-align_left d-inline-block">
                      <PopoverErrorButton className="slds-m-right_small" errors={formErrors.generalErrors} />
                    </span>
                  )}
                  <div className="slds-grid slds-grid_vertical-align-center">
                    <ButtonGroupContainer>
                      <button
                        className="slds-button slds-button_neutral collapsible-button collapsible-button-xl"
                        onClick={() => handleCopyToClipboard()}
                        title="Copy the record to the clipboard which can then pasted into a spreadsheet."
                      >
                        <Icon type="utility" icon="copy_to_clipboard" className="slds-button__icon slds-button__icon_left" omitContainer />
                        <span>Copy to Clipboard</span>
                      </button>
                      <DropDown
                        description="More copy formats"
                        className="slds-button_last"
                        dropDownClassName="slds-dropdown_actions"
                        position="right"
                        items={[
                          { id: 'csv', value: 'Copy as CSV' },
                          { id: 'json', value: 'Copy as JSON' },
                        ]}
                        onSelected={(item) => handleCopyToClipboard(item as CopyAsDataType)}
                      />
                    </ButtonGroupContainer>
                    <div className="slds-text-align_left d-inline-block">
                      <NotSeeingRecentMetadataPopover
                        className="slds-m-left_small"
                        header="Missing Fields?"
                        label="Not seeing all fields?"
                        refreshButtonLabel="Reload Fields"
                        org={selectedOrg}
                        viewInSalesforceSetup={{
                          label: 'View object in Salesforce setup',
                          title: 'View object in Salesforce setup',
                          link: `/lightning/setup/ObjectManager/${sobjectName}/Details/view`,
                        }}
                        onReload={() => {
                          setLoading(true);
                          fetchMetadata(true);
                        }}
                      />
                    </div>
                  </div>
                  <Grid
                    verticalAlign="center"
                    align="end"
                    wrap
                    className="slds-col_bump-left"
                    css={css`
                      row-gap: 0.5rem;
                    `}
                  >
                    <button
                      className="slds-button slds-button_neutral collapsible-button collapsible-button-xxxl"
                      onClick={() => setIsViewAsJson(!isViewAsJson)}
                      disabled={loading || !initialRecord}
                      title={isViewAsJson ? 'View as Record' : 'View as JSON'}
                    >
                      <Icon
                        type="utility"
                        icon={isViewAsJson ? 'record_lookup' : 'merge_field'}
                        className="slds-button__icon slds-button__icon_left"
                        omitContainer
                      />
                      <span>{isViewAsJson ? 'View as Record' : 'View as JSON'}</span>
                    </button>
                    <button
                      className="slds-button slds-button_neutral collapsible-button collapsible-button-xxxl"
                      onClick={() => {
                        setLoading(true);
                        fetchMetadata();
                      }}
                      disabled={loading || !initialRecord}
                      title="Reload the record from Salesforce"
                    >
                      <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
                      <span>Reload Record</span>
                    </button>
                    {canWriteRecords && (
                      <>
                        <button
                          className="slds-button slds-button_neutral"
                          onClick={() => onChangeAction('edit')}
                          disabled={loading || !initialRecord}
                        >
                          <Icon type="utility" icon="edit" className="slds-button__icon slds-button__icon_left" omitContainer />
                          Edit
                        </button>
                        <button
                          className="slds-button slds-button_neutral"
                          onClick={() => onChangeAction('clone')}
                          disabled={loading || !initialRecord}
                        >
                          <Icon type="utility" icon="copy" className="slds-button__icon slds-button__icon_left" omitContainer />
                          Clone
                        </button>
                      </>
                    )}
                    <button
                      className="slds-button slds-button_neutral collapsible-button collapsible-button-xl"
                      onClick={() => handleDownloadModalOpen()}
                      disabled={loading || !initialRecord}
                      title="Download the record"
                    >
                      <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
                      <span>Download</span>
                    </button>
                    <button className="slds-button slds-button_brand" onClick={() => onClose()}>
                      Close
                    </button>
                  </Grid>
                </div>
              )}
              {action !== 'view' && (
                <div
                  css={css`
                    display: grid;
                    grid-template-columns: 1fr auto 1fr;
                    align-items: center;
                  `}
                >
                  <div
                    css={css`
                      justify-self: start;
                    `}
                  >
                    <NotSeeingRecentMetadataPopover
                      className="slds-m-left_small"
                      header="Missing Fields?"
                      label="Not seeing all fields?"
                      refreshButtonLabel="Reload Fields"
                      org={selectedOrg}
                      viewInSalesforceSetup={{
                        label: 'View object in Salesforce setup',
                        title: 'View object in Salesforce setup',
                        link: `/lightning/setup/ObjectManager/${sobjectName}/Details/view`,
                      }}
                      onReload={() => {
                        setLoading(true);
                        fetchMetadata(true);
                      }}
                    />
                  </div>
                  <div
                    css={css`
                      justify-self: center;
                      display: flex;
                      margin-right: 35px;
                    `}
                  >
                    {formErrors.hasErrors && formErrors.generalErrors.length > 0 && (
                      <span className="slds-text-align_left d-inline-block">
                        <PopoverErrorButton errors={formErrors.generalErrors} />
                      </span>
                    )}
                    <button
                      className="slds-button slds-button_neutral"
                      onClick={() => {
                        hasEverBeenInViewMode.current ? onChangeAction('view') : onClose();
                      }}
                      disabled={loading || saving}
                    >
                      Cancel
                    </button>
                    <ButtonGroupContainer>
                      <button
                        className="slds-button slds-button_brand"
                        // The shortcut is conveyed by aria-keyshortcuts; repeating it in a title would double the announcement
                        aria-keyshortcuts={getAriaKeyshortcuts([getModifierKey(), 'enter'])}
                        {...ariaDisabledButtonProps(isSaveButtonDisabled, () => handleSave())}
                      >
                        Save
                      </button>
                      {showSaveWithErrorsButton && (
                        <DropDown
                          description="More save options"
                          className="slds-button_last"
                          dropDownClassName="slds-dropdown_actions"
                          position="right"
                          items={[{ id: 'save', value: 'Attempt save with errors' }]}
                          onSelected={(id) => {
                            if (id === 'save') {
                              handleSave(true);
                            }
                          }}
                        />
                      )}
                    </ButtonGroupContainer>
                  </div>
                </div>
              )}
            </Fragment>
          }
          onClose={() => onClose()}
        >
          <div ref={modalBodyRef}>
            {(loading || saving) && <Spinner />}
            {/* The spinner is the only sign that Save/Load is in progress, so mirror it for screen readers */}
            <AssistiveStatus message={saving ? 'Saving record' : loading ? 'Loading record' : ''} />
            {liveRegion}
            {!loading && initialRecord && (
              <>
                {/* Create and Edit do not show child records */}
                {!isViewAsJson && action !== 'view' && (
                  <UiRecordForm
                    org={selectedOrg}
                    action={action}
                    sobjectFields={sobjectFields || []}
                    picklistValues={picklistValues || {}}
                    record={initialRecord}
                    initialModifiedRecord={modifiedRecord}
                    saveErrors={formErrors.fieldErrors}
                    onChange={handleRecordChange}
                    viewRelatedRecord={viewRelatedRecord}
                  />
                )}
                {!isViewAsJson && action === 'view' && <Tabs tabs={tabs} />}
                {isViewAsJson && (
                  <div className="slds-p-around_large">
                    <MonacoEditor
                      height={
                        modalBodyRef.current?.parentElement?.clientHeight ? modalBodyRef.current?.parentElement?.clientHeight - 50 : '70vh'
                      }
                      defaultLanguage="json"
                      value={JSON.stringify(initialRecord, null, 2)}
                      options={{ readOnly: true }}
                    />
                  </div>
                )}
              </>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
};
