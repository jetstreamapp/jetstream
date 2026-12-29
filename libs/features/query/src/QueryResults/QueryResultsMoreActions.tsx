import { logger } from '@jetstream/shared/client-logger';
import { formatNumber, useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { REGEX, pluralizeIfMultiple } from '@jetstream/shared/utils';
import { AsyncJobNew, Maybe, SalesforceOrgUi } from '@jetstream/types';
import { DropDown, Input, getSfdcRetUrl, salesforceLoginAndRedirect, useConfirmation } from '@jetstream/ui';
import { fromJetstreamEvents } from '@jetstream/ui-core';
import { useCanPerformOperation } from '@jetstream/ui/app-state';
import { Query } from '@jetstreamapp/soql-parser-js';
import { Fragment, FunctionComponent, useState } from 'react';
import BulkUpdateFromQueryModal from './BulkUpdateFromQuery/BulkUpdateFromQueryModal';
import QueryResultsGetRecAsApexModal from './QueryResultsGetRecAsApexModal';
import { useCopyToAnotherOrg } from './useCopyToAnotherOrg';

export const MAX_BATCH = 200;
export const MAX_BULK = 10000;
const MAX_NEW_TABS = 50;

const BatchSize = ({ type = 'BULK', onBatchSizeChange }: { type?: 'BATCH' | 'BULK'; onBatchSizeChange: (val: number) => void }) => {
  const maxSize = type === 'BULK' ? MAX_BULK : MAX_BATCH;
  const [batchSize, setBatchSize] = useState(maxSize);
  useNonInitialEffect(() => {
    onBatchSizeChange(batchSize);
  }, [batchSize]);

  return (
    <Input
      id="batch-size"
      label="Batch Size"
      isRequired={true}
      hasError={!batchSize || batchSize > maxSize || batchSize < 1}
      errorMessageId="batch-size-error"
      errorMessage={`Batch size must be between 1 and ${formatNumber(maxSize)}`}
      labelHelp="The batch size determines how many records will be modified at a time. Only change this if you are experiencing issues with Salesforce governor limits."
    >
      <input
        id="batch-size"
        className="slds-input"
        placeholder="Set batch size"
        value={String(batchSize)}
        aria-describedby={'batch-size-error'}
        onChange={(ev) => {
          setBatchSize(parseInt(ev.target.value.replaceAll(REGEX.NOT_NUMERIC, '') || '0', 10));
        }}
      />
    </Input>
  );
};

export interface QueryResultsMoreActionsProps {
  selectedOrg: SalesforceOrgUi;
  sObject?: Maybe<string>;
  parsedQuery: Maybe<Query>;
  disabled?: boolean;
  records: any[];
  filteredRows: any[];
  selectedRows: any[];
  totalRecordCount: number;
  includeDeletedRecords?: boolean;
  /** Deleted records were included when the query ran, whatever the option says now */
  resultsIncludeDeleted?: boolean;
  refreshRecords: () => void;
  onCreateNewRecord: () => void;
}

export const QueryResultsMoreActions: FunctionComponent<QueryResultsMoreActionsProps> = ({
  selectedOrg,
  sObject,
  parsedQuery,
  disabled,
  records,
  filteredRows,
  selectedRows,
  totalRecordCount,
  includeDeletedRecords,
  resultsIncludeDeleted = false,
  refreshRecords,
  onCreateNewRecord,
}) => {
  const { confirm, setOptions } = useConfirmation();
  const [openModal, setOpenModal] = useState<false | 'bulk-update' | 'apex'>(false);
  const canWriteRecords = useCanPerformOperation('records.write');
  const canDeleteRecords = useCanPerformOperation('records.delete');

  const copyToAnotherOrg = useCopyToAnotherOrg({
    selectedOrg,
    sObject,
    parsedQuery,
    selectedRows,
    loadedRecordCount: records.length,
    totalRecordCount,
    includesDeleted: resultsIncludeDeleted,
  });

  function handleAction(
    id: 'bulk-delete' | 'bulk-undelete' | 'get-as-apex' | 'open-in-new-tab' | 'copy-to-another-org' | 'bulk-update' | 'new-record',
  ) {
    logger.log({ id, selectedRows });
    switch (id) {
      case 'copy-to-another-org': {
        copyToAnotherOrg.start();
        break;
      }
      case 'bulk-update': {
        setOpenModal('bulk-update');
        break;
      }
      case 'new-record': {
        onCreateNewRecord();
        break;
      }
      case 'bulk-delete': {
        if (!selectedRows) {
          return;
        }
        const recordCountText = `${selectedRows.length} ${pluralizeIfMultiple('Record', selectedRows)}`;
        confirm({
          content: (
            <div className="slds-m-around_medium">
              <p className="slds-align_absolute-center slds-m-bottom_small">
                Are you sure you want to <span className="slds-text-color_destructive slds-p-left_xx-small">delete {recordCountText}</span>?
              </p>
              <p>
                <strong>These records will be deleted from Salesforce.</strong> If you want to recover deleted records you can use the
                Salesforce Recycle Bin.
              </p>
              <BatchSize
                type="BATCH"
                onBatchSizeChange={(batchSize) => {
                  setOptions((prevValue) => ({
                    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
                    ...prevValue!,
                    submitDisabled: !batchSize || batchSize > MAX_BULK || batchSize < 1,
                    data: { batchSize },
                  }));
                }}
              />
            </div>
          ),
        })
          .then(({ batchSize }: { batchSize: number }) => {
            const jobs: AsyncJobNew[] = [
              { type: 'BulkDelete', title: `Delete ${recordCountText}`, org: selectedOrg, meta: { batchSize, records: selectedRows } },
            ];
            fromJetstreamEvents.emit({ type: 'newJob', payload: jobs });
          })
          .catch((ex) => {
            logger.info(ex);
            // user canceled
          });
        break;
      }
      case 'bulk-undelete': {
        if (!selectedRows) {
          return;
        }
        const recordCountText = `${selectedRows.length} ${pluralizeIfMultiple('Record', selectedRows)}`;
        confirm({
          content: (
            <div className="slds-m-around_medium">
              <p className="slds-align_absolute-center slds-m-bottom_small">
                <span>Are you sure you want to restore {recordCountText}</span>?
              </p>
              <p>Jetstream will attempt to restore these records from the Salesforce Recycle Bin.</p>
              <BatchSize
                type="BATCH"
                onBatchSizeChange={(batchSize) => {
                  setOptions((prevValue) => ({
                    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
                    ...prevValue!,
                    submitDisabled: !batchSize || batchSize > MAX_BULK || batchSize < 1,
                    data: { batchSize },
                  }));
                }}
              />
            </div>
          ),
        })
          .then(({ batchSize }: { batchSize: number }) => {
            const jobs: AsyncJobNew[] = [
              { type: 'BulkUndelete', title: `Restore ${recordCountText}`, org: selectedOrg, meta: { batchSize, records: selectedRows } },
            ];
            fromJetstreamEvents.emit({ type: 'newJob', payload: jobs });
          })
          .catch((ex) => {
            logger.info(ex);
            // user canceled
          });
        break;
      }
      case 'get-as-apex': {
        if (!selectedRows) {
          return;
        }
        setOpenModal('apex');
        break;
      }
      case 'open-in-new-tab': {
        if (!selectedRows) {
          return;
        }
        (selectedRows.length <= 15
          ? Promise.resolve()
          : confirm({
              content: (
                <div className="slds-m-around_medium">
                  <p className="slds-align_absolute-center slds-m-bottom_small">
                    You have a lot of records selected, are you sure you want to open {Math.min(selectedRows.length, MAX_NEW_TABS)} tabs?
                  </p>
                  {selectedRows.length > MAX_NEW_TABS && (
                    <p className="slds-align_absolute-center">
                      Only the first {MAX_NEW_TABS} records will be opened to prevent your browser from crashing.
                    </p>
                  )}
                </div>
              ),
            })
        )
          .then(() => {
            selectedRows.slice(0, MAX_NEW_TABS).forEach((record) => {
              const { url } = getSfdcRetUrl(record, record.Id);
              salesforceLoginAndRedirect({
                org: selectedOrg,
                returnUrl: url,
                skipFrontDoorAuth: true,
              });
            });
          })
          .catch((ex) => {
            logger.info(ex);
            // user canceled
          });
        break;
      }
      default:
        break;
    }
  }

  function handleBulkUpdateModalClose(didUpdate = false) {
    setOpenModal(false);
    didUpdate && refreshRecords();
  }

  return (
    <Fragment>
      <DropDown
        dropDownClassName="slds-dropdown_actions"
        position="right"
        leadingIcon={{ icon: 'settings', type: 'utility', description: 'More Actions' }}
        actionText="Record actions"
        disabled={disabled}
        items={[
          ...(canWriteRecords
            ? [
                {
                  id: 'bulk-update',
                  subheader: 'Actions',
                  value: 'Bulk update records',
                  disabled: !sObject || !totalRecordCount || !parsedQuery,
                  icon: {
                    icon: 'upload',
                    type: 'utility',
                  },
                },
                {
                  id: 'new-record',
                  value: 'Create new record',
                  disabled: !sObject || !parsedQuery,
                  trailingDivider: true,
                  icon: {
                    icon: 'record_create',
                    type: 'utility',
                  },
                },
              ]
            : []),
          ...(canDeleteRecords
            ? [
                {
                  id: 'bulk-delete',
                  subheader: 'Selected Record Actions',
                  value: 'Delete selected records',
                  disabled: disabled || selectedRows.length === 0,
                  icon: {
                    icon: 'delete',
                    type: 'utility',
                  },
                },
                {
                  id: 'bulk-undelete',
                  value: 'Restore records from the Recycle Bin',
                  disabled: !includeDeletedRecords || disabled || selectedRows.length === 0,
                  icon: {
                    icon: 'undelete',
                    type: 'utility',
                  },
                },
              ]
            : []),
          {
            id: 'get-as-apex',
            // Heads the section when the delete actions above it are hidden
            subheader: canDeleteRecords ? undefined : 'Selected Record Actions',
            value: 'Convert selected records to Apex',
            disabled: disabled || selectedRows.length === 0,
            icon: {
              icon: 'apex',
              type: 'utility',
            },
          },
          {
            id: 'open-in-new-tab',
            value: 'Open selected records in Salesforce',
            disabled: disabled || selectedRows.length === 0,
            icon: {
              icon: 'new_window',
              type: 'utility',
            },
          },
          ...(copyToAnotherOrg.isOffered
            ? [
                {
                  id: 'copy-to-another-org',
                  value: copyToAnotherOrg.label,
                  disabled: disabled || !!copyToAnotherOrg.disabledReason,
                  title: copyToAnotherOrg.disabledReason ?? copyToAnotherOrg.hint,
                  icon: {
                    icon: 'copy',
                    type: 'utility',
                  },
                },
              ]
            : []),
        ]}
        onSelected={(item) => handleAction(item as Parameters<typeof handleAction>[0])}
      />

      {openModal === 'bulk-update' && sObject && totalRecordCount && parsedQuery && (
        <BulkUpdateFromQueryModal
          selectedOrg={selectedOrg}
          sobject={sObject}
          parsedQuery={parsedQuery}
          records={records || []}
          filteredRecords={filteredRows}
          selectedRecords={selectedRows}
          totalRecordCount={totalRecordCount || 0}
          onModalClose={handleBulkUpdateModalClose}
        />
      )}

      {openModal === 'apex' && sObject && (
        <QueryResultsGetRecAsApexModal org={selectedOrg} records={selectedRows} sobjectName={sObject} onClose={() => setOpenModal(false)} />
      )}
    </Fragment>
  );
};

export default QueryResultsMoreActions;
