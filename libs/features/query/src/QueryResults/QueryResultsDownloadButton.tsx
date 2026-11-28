import { logger } from '@jetstream/shared/client-logger';
import { AsyncJobNew, BulkDownloadJob, Maybe, QueryResultsColumn, SalesforceOrgUi } from '@jetstream/types';
import { DownloadFromServerOpts, Icon, RecordDownloadModal } from '@jetstream/ui';
import { fromJetstreamEvents, fromQueryState } from '@jetstream/ui-core';
import { applicationCookieState, googleDriveAccessState, useCanAccessTool } from '@jetstream/ui/app-state';
import { composeQuery, parseQuery } from '@jetstreamapp/soql-parser-js';
import { useAtomValue } from 'jotai';
import { Fragment, useState } from 'react';
import { replaceFieldSetsWithColumns } from './query-results-utils';

export interface QueryResultsDownloadButtonProps {
  selectedOrg: SalesforceOrgUi;
  sObject?: Maybe<string>;
  soql: string;
  columns?: QueryResultsColumn[];
  disabled: boolean;
  isTooling: boolean;
  nextRecordsUrl: Maybe<string>;
  fields: string[];
  subqueryFields: Maybe<Record<string, string[]>>;
  records: any[];
  filteredRows: any[];
  selectedRows: any[];
  totalRecordCount: number;
}

export const QueryResultsDownloadButton = ({
  selectedOrg,
  sObject,
  soql,
  columns,
  disabled,
  isTooling,
  nextRecordsUrl,
  fields,
  subqueryFields,
  records,
  filteredRows,
  selectedRows,
  totalRecordCount,
}: QueryResultsDownloadButtonProps) => {
  const { google_apiKey, google_appId, google_clientId, serverUrl } = useAtomValue(applicationCookieState);
  const { hasGoogleDriveAccess, googleShowUpgradeToPro } = useAtomValue(googleDriveAccessState);
  const [isDownloadModalOpen, setModalOpen] = useState<boolean>(false);
  const includeDeletedRecords = useAtomValue(fromQueryState.queryIncludeDeletedRecordsState);
  const canUseLoadTool = useCanAccessTool('load');

  function handleDownloadFromServer(options: DownloadFromServerOpts) {
    const {
      fileFormat,
      fileName,
      fields,
      includeSubquery,
      recordsToInclude,
      hasAllRecords,
      googleFolder,
      includeDeletedRecords,
      useBulkApi,
      loadTemplate,
    } = options;
    let _soql = soql;

    // Adjust the SOQL query to only include the fields specified (e.x. remove invalid fields for bulk API)
    try {
      const query = parseQuery(soql);
      // Expanded before filtering, while the subqueries are still there to tell their columns apart
      if (useBulkApi && query.fields) {
        query.fields = replaceFieldSetsWithColumns(query.fields, fields);
      }
      const fieldValues = new Set(fields);
      query.fields = query.fields?.filter((field) => {
        if (field.type === 'Field' || field.type === 'FieldTypeof') {
          return fieldValues.has(field.field);
        }
        if (field.type === 'FieldRelationship' && field.rawValue) {
          return fieldValues.has(field.rawValue);
        }
        if (field.type === 'FieldSubquery' && !includeSubquery) {
          return false;
        }
        return true;
      });
      _soql = composeQuery(query);
    } catch (ex) {
      logger.warn('Failed processing or parse SOQL query', ex);
    }

    const jobs: AsyncJobNew<BulkDownloadJob>[] = [
      {
        type: 'BulkDownload',
        title: `Download Records`,
        org: selectedOrg,
        meta: {
          serverUrl,
          sObject: sObject || '',
          soql: _soql,
          isTooling,
          includeDeletedRecords,
          useBulkApi,
          fields,
          subqueryFields,
          records: recordsToInclude || records || [],
          totalRecordCount: totalRecordCount || 0,
          nextRecordsUrl,
          hasAllRecords,
          fileFormat,
          fileName,
          includeSubquery,
          googleFolder,
          loadTemplate,
        },
      },
    ];
    fromJetstreamEvents.emit({ type: 'newJob', payload: jobs });
  }

  return (
    <Fragment>
      <button className="slds-button slds-button_brand" onClick={() => setModalOpen(true)} disabled={disabled}>
        <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
        Download
      </button>
      {isDownloadModalOpen && (
        <RecordDownloadModal
          org={selectedOrg}
          googleIntegrationEnabled={hasGoogleDriveAccess}
          googleShowUpgradeToPro={googleShowUpgradeToPro}
          google_apiKey={google_apiKey}
          google_appId={google_appId}
          google_clientId={google_clientId}
          downloadModalOpen={isDownloadModalOpen}
          columns={columns}
          fields={fields || []}
          subqueryFields={subqueryFields || {}}
          records={records || []}
          filteredRecords={filteredRows}
          selectedRecords={selectedRows}
          totalRecordCount={totalRecordCount || 0}
          onModalClose={() => setModalOpen(false)}
          includeDeletedRecords={includeDeletedRecords}
          onDownloadFromServer={handleDownloadFromServer}
          loadTemplateOption={sObject && !isTooling ? { sobject: sObject, showLoadToolLink: canUseLoadTool } : undefined}
        />
      )}
    </Fragment>
  );
};

export default QueryResultsDownloadButton;
