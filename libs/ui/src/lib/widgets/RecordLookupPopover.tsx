import { css } from '@emotion/react';
import { describeGlobal, describeSObject, queryWithCache } from '@jetstream/shared/data';
import { appActionObservable, useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { CloneEditView, RecordWithAuditFields, SalesforceOrgUi } from '@jetstream/types';
import { useCanPerformOperation } from '@jetstream/ui/app-state';
import { FunctionComponent, ReactNode, useEffect, useRef, useState } from 'react';
import { dataTableDateFormatter } from '../data-table/data-table-formatters';
import ReadOnlyFormElement from '../form/readonly-form-element/ReadOnlyFormElement';
import Grid from '../grid/Grid';
import GridCol from '../grid/GridCol';
import { Popover } from '../popover/Popover';
import ScopedNotification from '../scoped-notification/ScopedNotification';
import AssistiveStatus from './AssistiveStatus';
import Icon from './Icon';
import { KeyboardShortcut } from './KeyboardShortcut';
import SalesforceLogin, { salesforceLoginAndRedirect } from './SalesforceLogin';
import Spinner from './Spinner';

export interface RecordLookupPopoverProps {
  org: SalesforceOrgUi;
  serverUrl: string;
  recordId: string;
  skipFrontDoorAuth?: boolean;
  returnUrl?: string;
  isTooling?: boolean;
  /** Custom content to render as the popover trigger. Defaults to the recordId. */
  displayValue?: ReactNode;
  /** Remove the trigger from the page tab order (tabIndex=-1). Used when rendered inside a data-table
   * cell, where the grid is a single tab stop and the popover is opened via keyboard activation. */
  removeFromTabOrder?: boolean;
  onRecordAction?: (action: CloneEditView, recordId: string, sobjectName: string) => void;
}

export const RecordLookupPopover: FunctionComponent<RecordLookupPopoverProps> = ({
  org,
  serverUrl,
  recordId,
  skipFrontDoorAuth,
  returnUrl,
  isTooling,
  displayValue,
  removeFromTabOrder,
}) => {
  const isMounted = useRef(true);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [sobjectLabel, setSobjectLabel] = useState<string | null>(null);
  const [sobjectName, setSobjectName] = useState<string | null>(null);
  const [record, setRecord] = useState<RecordWithAuditFields | null>(null);
  const canWriteRecords = useCanPerformOperation('records.write');

  useNonInitialEffect(() => {
    setLoading(false);
    setErrorMessage(null);
    setSobjectName(null);
    setSobjectLabel(null);
    setRecord(null);
    // The same record Id can exist in two orgs (a sandbox copied from production), so the org is part of what is cached
  }, [recordId, org?.uniqueId]);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const fetchRecord = async (reload = false) => {
    try {
      if (!reload && record) {
        return;
      }
      setLoading(true);
      const keyPrefix = recordId.substring(0, 3);
      const describeGlobalResults = await describeGlobal(org, isTooling);
      if (!isMounted.current) {
        return;
      }

      let sobject = describeGlobalResults.data.sobjects.find((sobject) => sobject.keyPrefix === keyPrefix);
      if (!sobject) {
        // The stored list of objects may predate this record's object, so ask the org before giving up
        const freshResults = await describeGlobal(org, isTooling, true);
        if (!isMounted.current) {
          return;
        }
        sobject = freshResults.data.sobjects.find((sobject) => sobject.keyPrefix === keyPrefix);
      }
      if (!sobject) {
        setErrorMessage(`An object with the prefix "${keyPrefix}" was not found.`);
        return;
      }
      setSobjectName(sobject.name);
      setSobjectLabel(sobject.label);
      const fields = await describeSObject(org, sobject.name, isTooling).then((result) => result.data.fields);
      if (!isMounted.current) {
        return;
      }

      let fieldsToQuery = new Set(['Id', 'Name', 'CreatedDate', 'CreatedById', 'LastModifiedDate', 'LastModifiedById']);
      fieldsToQuery = new Set(fields.filter((field) => fieldsToQuery.has(field.name)).map((field) => field.name));
      if (fieldsToQuery.has('CreatedById')) {
        fieldsToQuery.add('CreatedBy.Name');
      }
      if (fieldsToQuery.has('LastModifiedById')) {
        fieldsToQuery.add('LastModifiedBy.Name');
      }

      const queryResults = await queryWithCache<RecordWithAuditFields>(
        org,
        `SELECT ${Array.from(fieldsToQuery).join(', ')} FROM ${sobject.name} WHERE Id = '${recordId}'`,
        isTooling,
        reload,
      );
      if (!isMounted.current) {
        return;
      }

      const _record = queryResults.data.queryResults.records[0];

      if (!_record) {
        setErrorMessage(`A record with id "${recordId}" for object "${sobject.name}" was not found.`);
      }

      setRecord(_record);
    } catch {
      setErrorMessage(`There was an error getting the record data.`);
    } finally {
      setLoading(false);
    }
  };

  if (!recordId) {
    return null;
  }

  return (
    <Popover
      size="large"
      onChange={(isOpen) => isOpen && fetchRecord()}
      panelProps={{
        'aria-label': 'Record details',
        onDoubleClick: (event) => event.stopPropagation(),
      }}
      content={
        <div>
          {/* Focus starts on Close (M58), so the async result must be announced rather than discovered */}
          <AssistiveStatus message={loading ? 'Loading record' : errorMessage || (record ? 'Record loaded' : '')} />
          <SalesforceLogin serverUrl={serverUrl} org={org} returnUrl={returnUrl} skipFrontDoorAuth={skipFrontDoorAuth}>
            View in Salesforce
          </SalesforceLogin>
          <Grid
            css={css`
              min-height: 140px;
            `}
            className="slds-is-relative slds-m-top_x-small"
          >
            <Grid wrap gutters>
              {loading && <Spinner />}
              {errorMessage && (
                <GridCol size={12}>
                  <ScopedNotification theme="error">{errorMessage}</ScopedNotification>
                </GridCol>
              )}
              {record && (
                <>
                  <GridCol size={12}>
                    <ReadOnlyFormElement
                      id="Object"
                      label="Object"
                      className="slds-p-bottom_x-small"
                      value={`${sobjectLabel} (${sobjectName})`}
                      bottomBorder
                    />
                  </GridCol>
                  <GridCol size={6}>
                    <ReadOnlyFormElement id="Id" label="Id" className="slds-p-bottom_x-small" value={record.Id} bottomBorder />
                  </GridCol>
                  <GridCol size={6}>
                    <ReadOnlyFormElement id="Name" label="Name" className="slds-p-bottom_x-small" value={record.Name} bottomBorder />
                  </GridCol>
                  <GridCol size={6}>
                    <ReadOnlyFormElement
                      id="CreatedBy"
                      label="Created By"
                      className="slds-p-bottom_x-small"
                      value={record.CreatedBy?.Name || record.CreatedById}
                      bottomBorder
                    />
                  </GridCol>
                  <GridCol size={6}>
                    <ReadOnlyFormElement
                      id="CreatedDate"
                      label="Created Date"
                      className="slds-p-bottom_x-small"
                      value={dataTableDateFormatter(record.CreatedDate)}
                      bottomBorder
                    />
                  </GridCol>
                  <GridCol size={6}>
                    <ReadOnlyFormElement
                      id="LastModifiedBy"
                      label="LastModified By"
                      className="slds-p-bottom_x-small"
                      value={record.LastModifiedBy?.Name || record.LastModifiedById}
                      bottomBorder
                    />
                  </GridCol>
                  <GridCol size={6}>
                    <ReadOnlyFormElement
                      id="LastModifiedDate"
                      label="Last Modified Date"
                      className="slds-p-bottom_x-small"
                      value={dataTableDateFormatter(record.LastModifiedDate)}
                      bottomBorder
                    />
                  </GridCol>
                  <GridCol size={12} className="slds-m-top_small">
                    <div className="slds-grid slds-text-small slds-text-color_weak">
                      Use <KeyboardShortcut className="slds-m-left_x-small" keys={['shift', 'click']} /> to skip this popup
                    </div>
                  </GridCol>
                </>
              )}
            </Grid>
          </Grid>
        </div>
      }
      footer={
        !!record && !errorMessage ? (
          <footer className="slds-popover__footer">
            <Grid align="spread">
              <div>
                <button
                  className="slds-button slds-button_neutral"
                  onClick={() => appActionObservable.next({ action: 'VIEW_RECORD', payload: { recordId, objectName: sobjectName, org } })}
                >
                  <Icon type="utility" icon="preview" className="slds-button__icon slds-button__icon_left" omitContainer />
                  View Record
                </button>
                {canWriteRecords && (
                  <button
                    className="slds-button slds-button_neutral slds-p-left_x-small"
                    onClick={() => appActionObservable.next({ action: 'EDIT_RECORD', payload: { recordId, objectName: sobjectName, org } })}
                  >
                    <Icon type="utility" icon="edit" className="slds-button__icon slds-button__icon_left" omitContainer />
                    Edit Record
                  </button>
                )}
              </div>
              <button className="slds-button" disabled={loading} onClick={() => fetchRecord(true)}>
                <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
                Reload
              </button>
            </Grid>
          </footer>
        ) : undefined
      }
      buttonProps={{ className: 'slds-button', ...(removeFromTabOrder ? { tabIndex: -1 } : {}) }}
    >
      <span
        onClick={(event) => {
          if (event.shiftKey || event.ctrlKey || event.metaKey) {
            event.stopPropagation();
            event.preventDefault();
            salesforceLoginAndRedirect({
              serverUrl,
              org,
              returnUrl,
              skipFrontDoorAuth,
            });
          }
        }}
      >
        {displayValue ?? recordId}
      </span>
    </Popover>
  );
};

export default RecordLookupPopover;
