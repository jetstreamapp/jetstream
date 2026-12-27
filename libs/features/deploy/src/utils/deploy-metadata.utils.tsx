import { getMetadataLabelFromFullName, ListMetadataResultItem } from '@jetstream/connected-ui';
import { logger } from '@jetstream/shared/client-logger';
import { DATE_FORMATS, INDEXED_DB } from '@jetstream/shared/constants';
import { getLocalStore } from '@jetstream/shared/data';
import { tracker } from '@jetstream/shared/ui-utils';
import { decodeURIComponentSafe, ensureArray, getSuccessOrFailureChar, orderValues, pluralizeFromNumber } from '@jetstream/shared/utils';
import {
  ChangeSet,
  ContextMenuItem,
  DeployMetadataTableRow,
  DeployOptions,
  DeployResult,
  ListMetadataResult,
  Maybe,
  SalesforceDeployHistoryItem,
  SalesforceDeployHistoryType,
  SalesforceOrgUi,
} from '@jetstream/types';
import {
  ColumnWithFilter,
  ContextAction,
  ContextMenuActionData,
  copyGenericTableDataToClipboard,
  Grid,
  Icon,
  SELECT_COLUMN_KEY,
  SelectColumn,
  SelectFormatter,
  SelectHeaderGroupRenderer,
  setColumnFromType,
  Spinner,
  Tooltip,
} from '@jetstream/ui';
import { composeQuery, getField, Query } from '@jetstreamapp/soql-parser-js';
import { endOfDay } from 'date-fns/endOfDay';
import { formatDate } from 'date-fns/format';
import { formatISO } from 'date-fns/formatISO';
import { isAfter } from 'date-fns/isAfter';
import { isBefore } from 'date-fns/isBefore';
import { isValid as isDateValid } from 'date-fns/isValid';
import { parseISO } from 'date-fns/parseISO';
import { startOfDay } from 'date-fns/startOfDay';
import JSZip from 'jszip';
import isDate from 'lodash/isDate';
import isString from 'lodash/isString';
import { ReactNode } from 'react';

const MAX_HISTORY_ITEMS = 500;

export function getDeploymentStatusUrl(id: string) {
  // double encode retUrl
  const address = encodeURIComponent(
    `/changemgmt/monitorDeploymentsDetails.apexp?asyncId=${id}&retURL=${encodeURIComponent('/changemgmt/monitorDeployment.apexp')}`,
  );
  return `/lightning/setup/DeployStatus/page?address=${address}`;
}

export function getLightningChangesetUrl(changeset: ChangeSet) {
  if (!changeset) {
    return null;
  }
  const address = encodeURIComponent(changeset.link);
  return `/lightning/setup/OutboundChangeSet/page?address=${address}`;
}

export async function getHistory() {
  try {
    return (await getLocalStore().getItem<SalesforceDeployHistoryItem[]>(INDEXED_DB.KEYS.deployHistory)) || [];
  } catch (ex) {
    logger.warn('[DEPLOY][HISTORY][GET ERROR]', ex);
    return [];
  }
}

export async function getHistoryItemFile(item: SalesforceDeployHistoryItem) {
  let file: ArrayBuffer | null = null;
  if (item.fileKey) {
    file = await getLocalStore().getItem<ArrayBuffer>(item.fileKey);
  }
  if (!file) {
    throw new Error('The package file is not available');
  }
  return file;
}

/** Whether a date falls on or between two calendar days in the user's time zone. An omitted day leaves that side open. */
export function isWithinInclusiveDays(date: Date | string, firstDay?: Maybe<Date>, lastDay?: Maybe<Date>): boolean {
  if (firstDay && isBefore(date, startOfDay(firstDay))) {
    return false;
  }
  return !lastDay || !isAfter(date, endOfDay(lastDay));
}

export async function saveHistory({
  sourceOrg,
  destinationOrg,
  type,
  start,
  metadata,
  deployOptions,
  results,
  file,
  validatedDeployId,
}: {
  sourceOrg?: Pick<SalesforceOrgUi, 'uniqueId' | 'label' | 'orgName'>;
  destinationOrg: SalesforceOrgUi;
  type: SalesforceDeployHistoryType;
  start: Date;
  metadata?: Record<string, ListMetadataResult[]>;
  deployOptions: DeployOptions;
  results?: DeployResult;
  file?: ArrayBuffer | string | null;
  validatedDeployId?: string;
}) {
  try {
    if (file && isString(file)) {
      try {
        file = await (
          await JSZip.loadAsync(file, { base64: true })
        ).generateAsync({ type: 'arraybuffer', compression: 'DEFLATE', compressionOptions: { level: 1 } });
      } catch (ex) {
        logger.warn('[DEPLOY][HISTORY][ZIP PROCESSING ERROR]', ex);
        file = null;
        tracker.error('DeployMetadataHistory: error generating zip from base64', ex);
      }
    }

    const newItem: SalesforceDeployHistoryItem = {
      key: `${destinationOrg.uniqueId}:${type}:${start.toISOString()}`,
      destinationOrg: {
        uniqueId: destinationOrg.uniqueId,
        label: destinationOrg.label,
        orgName: destinationOrg.orgName || '',
      },
      start,
      finish: new Date(),
      url: results?.id ? getDeploymentStatusUrl(results.id) : null,
      status: results?.status || 'Failed',
      type,
      errorMessage: results?.errorMessage,
      metadata,
      deployOptions,
      results,
    };
    if (validatedDeployId) {
      newItem.validatedDeployId = validatedDeployId;
    }
    if (sourceOrg) {
      newItem.sourceOrg = {
        uniqueId: sourceOrg.uniqueId,
        label: sourceOrg.label,
        orgName: sourceOrg.orgName || '',
      };
    }
    const localStore = getLocalStore();
    // The package file is only retained on IndexedDB — the other drivers cannot hold a blob this size
    const canStorePackageFile = !!file && localStore.driver() === localStore.INDEXEDDB;
    if (canStorePackageFile) {
      newItem.fileKey = `${INDEXED_DB.KEYS.deployHistory}:FILE:${newItem.key}`;
    }
    const existingItems = await getHistory();
    existingItems.unshift(newItem);
    try {
      await localStore.setItem<SalesforceDeployHistoryItem[]>(INDEXED_DB.KEYS.deployHistory, existingItems.slice(0, MAX_HISTORY_ITEMS));
      logger.log('[DEPLOY][HISTORY][SAVE]', { newItem });

      if (canStorePackageFile && newItem.fileKey) {
        await localStore.setItem(newItem.fileKey, file);
      }
    } catch (ex) {
      logger.warn('[DEPLOY][HISTORY][SAVE ERROR]', ex);
    }
    // delete files, if exists, for history items that were evicted from cache
    try {
      if (existingItems.length > MAX_HISTORY_ITEMS) {
        for (const item of existingItems.slice(MAX_HISTORY_ITEMS).filter((item) => item.fileKey)) {
          item.fileKey && (await getLocalStore().removeItem(item.fileKey));
        }
      }
    } catch (ex) {
      logger.warn('[DEPLOY][HISTORY][CLEANUP ERROR] Error cleaning up files', ex);
    }
  } catch (ex) {
    logger.warn('[DEPLOY][HISTORY][SAVE ERROR]', ex);
  }
}

export function getQueryForUsers(): string {
  const query: Query = {
    fields: [getField('Id'), getField('Name'), getField('FirstName'), getField('LastName'), getField('Username'), getField('IsActive')],
    sObject: 'User',
    orderBy: [
      {
        field: 'Name',
        order: 'ASC',
      },
    ],
  };
  const soql = composeQuery(query);
  logger.log('getQueryForUsers()', soql);
  return soql;
}

export function getQueryForPackage(): string {
  const query: Query = {
    fields: [getField('Id'), getField('Name'), getField('Description'), getField('IsManaged'), getField('Source'), getField('Status')],
    sObject: 'Project',
    orderBy: [
      {
        field: 'Name',
        order: 'ASC',
      },
    ],
    where: {
      left: {
        field: 'IsManaged',
        operator: '=',
        value: 'FALSE',
        literalType: 'BOOLEAN',
      },
      operator: 'AND',
      right: {
        left: {
          field: 'Status',
          operator: '=',
          value: 'ACTIVE',
          literalType: 'STRING',
        },
      },
    },
  };
  const soql = composeQuery(query);
  logger.log('getQueryForPackage()', soql);
  return soql;
}

export function getColumnDefinitions(onViewItem?: (row: DeployMetadataTableRow) => void): ColumnWithFilter<DeployMetadataTableRow>[] {
  const output: ColumnWithFilter<DeployMetadataTableRow>[] = [
    {
      ...SelectColumn,
      key: SELECT_COLUMN_KEY,
      resizable: false,
      renderCell: (args) => {
        const { row } = args;
        if (row.loading) {
          return null;
        } else if (row.error) {
          return (
            <Grid align="center" className="slds-text-color_error">
              <em>Error loading metadata</em>
            </Grid>
          );
        } else if (!row.metadata) {
          return (
            <Grid align="center" className="slds-text-color_weak">
              <em>No metadata found</em>
            </Grid>
          );
        }
        return SelectColumn.renderCell?.(args) || <SelectFormatter {...args} />;
      },
      renderGroupCell: (args) => {
        const { childRows } = args;
        // Don't allow selection if child rows are loading
        if (childRows.length === 0 || (childRows.length === 1 && (childRows[0].loading || !childRows[0].metadata))) {
          return null;
        }
        return SelectColumn.renderGroupCell?.(args) || <SelectHeaderGroupRenderer {...args} />;
      },
      colSpan: (args) => {
        if (args.type === 'ROW') {
          const { row } = args;
          if (!row?.loading && !row?.metadata) {
            return 3;
          }
        }
        return 1;
      },
    },
    {
      ...setColumnFromType('typeLabel', 'text'),
      name: '',
      key: 'typeLabel',
      width: 40,
      frozen: true,
      // In the group header this cell spans the rest of the row (after the select-all checkbox) so the
      // chevron + type label + count read as one wide expand/collapse target. The clamp in GridGroupRow
      // caps the span at the remaining columns. Returns undefined for data rows (they keep this 40px cell).
      colSpan: (args) => (args.type === 'GROUP' ? Number.MAX_SAFE_INTEGER : undefined),
      // Rows are grouped by typeLabel, so the per-row value is redundant (it's shown in the group header).
      // For child rows, surface a shortcut to view this single item's metadata; group headers keep the chevron toggle below.
      renderCell: ({ row }) =>
        row.metadata ? (
          <div className="slds-grid slds-grid_align-center slds-grid_vertical-align-center h-100 w-100">
            <Tooltip ariaRole="label" content="View metadata">
              <button className="slds-button slds-button_icon" onClick={() => onViewItem?.(row)} tabIndex={-1}>
                <Icon type="utility" icon="preview" className="slds-button__icon" omitContainer title="View metadata" />
              </button>
            </Tooltip>
          </div>
        ) : null,
      renderGroupCell: ({ isExpanded, toggleGroup, groupKey, childRows }) => (
        <button
          type="button"
          className="jgrid-group-toggle slds-button_reset slds-grid slds-grid_vertical-align-center h-100 w-100"
          onClick={toggleGroup}
          title="Toggle collapse"
          tabIndex={-1}
        >
          <Icon
            icon={isExpanded ? 'chevrondown' : 'chevronright'}
            type="utility"
            className="slds-icon slds-icon-text-default slds-icon_x-small slds-m-right_xx-small"
          />
          <span className="jgrid-group-toggle-label slds-truncate">{groupKey as string}</span>
          {!childRows.some((row) => row.loading) && (
            <span className="slds-m-left_xx-small slds-text-body_small slds-text-color_weak">
              {/* Exclude the "No metadata found" placeholder row (a row without metadata) from the count. */}(
              {childRows.filter((row) => row.metadata).length})
            </span>
          )}
        </button>
      ),
    },
    {
      ...setColumnFromType('fullName', 'text'),
      name: 'Name',
      key: 'fullName',
      frozen: true,
      renderCell: ({ row }) => (row.loading ? <Spinner size={'x-small'} /> : row.fullName),
      width: 250,
    },
    {
      ...setColumnFromType('lastModifiedByName', 'text'),
      name: 'Last Modified By',
      key: 'lastModifiedByName',
      width: 160,
      colSpan: (args) => {
        if (args.type === 'ROW') {
          const { row } = args;
          if (!row?.loading && !row?.metadata) {
            return 5;
          }
        }
        return 1;
      },
    },
    {
      ...setColumnFromType('lastModifiedDate', 'date'),
      renderCell: ({ row }) => dataTableDateFormatter(row.lastModifiedDate),
      name: 'Last Modified',
      key: 'lastModifiedDate',
      width: 202,
    },
    {
      ...setColumnFromType('createdByName', 'text'),
      name: 'Created By',
      key: 'createdByName',
      width: 150,
    },
    {
      ...setColumnFromType('createdDate', 'date'),
      renderCell: ({ row }) => dataTableDateFormatter(row.createdDate),
      name: 'Created',
      key: 'createdDate',
      width: 202,
    },
    {
      ...setColumnFromType('manageableState', 'text'),
      name: 'Manageable State',
      key: 'manageableState',
      width: 170,
    },
  ];

  return output;
}

/** Custom action: copy the clicked column's values for only the right-clicked row's metadata type. */
const COPY_COL_TYPE = 'COPY_COL_TYPE';

/**
 * Per-cell context menu for the deployment table. Only data rows get a menu (group headers aren't passed
 * here); the type-scoped copy uses the right-clicked row's `typeLabel` in its label and filters to it.
 */
export function getDeploymentTableContextMenuItems(data: ContextMenuActionData<DeployMetadataTableRow>): ContextMenuItem[] {
  // The select column carries no copyable data.
  if (data.column.key === SELECT_COLUMN_KEY) {
    return [];
  }
  return [
    { label: `Copy column (${data.row.typeLabel})`, value: COPY_COL_TYPE },
    { label: 'Copy column (All Types)', value: 'COPY_COL', trailingDivider: true },
    { label: 'Copy row to clipboard (Excel)', value: 'COPY_ROW_EXCEL', trailingDivider: true },
    { label: 'Copy Table to clipboard (Excel)', value: 'COPY_TABLE' },
    { label: 'Copy Table to clipboard (CSV)', value: 'COPY_TABLE_CSV' },
    { label: 'Copy Table to clipboard (JSON)', value: 'COPY_TABLE_JSON' },
  ];
}

export function handleDeploymentTableContextMenuAction(item: ContextMenuItem, data: ContextMenuActionData<DeployMetadataTableRow>): void {
  const fields = data.columns.map((column) => column.key);
  if (item.value === COPY_COL_TYPE) {
    // Scope the column copy to the right-clicked row's metadata type, then reuse the standard column copy.
    const rowsForType = data.rows.filter((row) => row.typeLabel === data.row.typeLabel);
    copyGenericTableDataToClipboard('COPY_COL', fields, { ...data, rows: rowsForType });
    return;
  }
  copyGenericTableDataToClipboard(item.value as ContextAction, fields, data);
}

const dataTableDateFormatter = (dateOrDateTime: Maybe<Date | string>): ReactNode => {
  if (!dateOrDateTime) {
    return null;
  }
  try {
    let showWarning = false;
    let value: string;
    if (isDate(dateOrDateTime)) {
      if (!isDateValid(dateOrDateTime)) {
        return String(dateOrDateTime);
      }
      value = formatDate(dateOrDateTime, DATE_FORMATS.YYYY_MM_DD_HH_mm_ss_a);
      showWarning = dateOrDateTime.getFullYear() <= 1970;
    } else if (dateOrDateTime.length === 28) {
      const date = parseISO(dateOrDateTime);
      if (!isDateValid(date)) {
        return dateOrDateTime;
      }
      value = formatDate(date, DATE_FORMATS.YYYY_MM_DD_HH_mm_ss_a);
      showWarning = date.getFullYear() <= 1970;
    } else {
      return dateOrDateTime;
    }

    if (showWarning) {
      return (
        <Grid verticalAlign="center">
          <div>{value}</div>
          <Tooltip content="Accurate date is not available for this item, this is a Salesforce limitation.">
            <Icon
              type="utility"
              icon="warning"
              className="slds-icon slds-icon-text-warning slds-icon_x-small slds-m-left_xx-small"
              containerClassname="slds-icon_container slds-icon-utility-warning"
            />
          </Tooltip>
        </Grid>
      );
    }
    return value;
  } catch (ex) {
    logger.warn('[DEPLOY][METADATA TABLE][DATE FORMAT ERROR]', ex, { inputValue: dateOrDateTime });
    return String(dateOrDateTime);
  }
};

/** A metadata type that finished loading without error and has no components (shown as "No metadata found") */
export function isEmptyMetadataTypeRow({ loading, error, metadata }: DeployMetadataTableRow): boolean {
  return !loading && !error && !metadata;
}

export function getRows(listMetadataItems: Record<string, ListMetadataResultItem>): DeployMetadataTableRow[] {
  const output: DeployMetadataTableRow[] = [];

  orderValues(Object.keys(listMetadataItems)).forEach((metadataType) => {
    const { type, error, folder, items, lastRefreshed, loading } = listMetadataItems[metadataType];
    const typeLabel = getMetadataLabelFromFullName(type);
    if (loading || error) {
      // LOADING ROW
      output.push({
        key: metadataType,
        loading,
        lastRefreshed,
        error,
        type,
        typeLabel,
        folder,
      });
    } else if (items.length > 0) {
      // METADATA RETURNED
      items.forEach((metadata) => {
        const { id, fullName, lastModifiedByName, lastModifiedDate, createdByName, createdDate, manageableState } = metadata;
        output.push({
          key: `${metadataType}-${fullName}-${id}`,
          loading,
          lastRefreshed,
          error,
          type,
          typeLabel,
          folder,
          fullName,
          lastModifiedByName,
          lastModifiedDate,
          createdByName,
          createdDate,
          metadata,
          manageableState,
        });
      });
    } else {
      // EMPTY ROW - NO ITEMS RETURNED
      output.push({
        key: metadataType,
        loading,
        lastRefreshed,
        error,
        type,
        typeLabel,
        folder,
      });
    }
  });

  return output;
}

export function convertRowsForExport(
  rows: DeployMetadataTableRow[],
  selectedRows: Set<DeployMetadataTableRow>,
  limitToSelected = false,
): Record<string, any>[] {
  return rows
    .filter((row) => row.fullName && row.metadata && (!limitToSelected || selectedRows.has(row)))
    .map((row) => ({
      Id: row.metadata?.id,
      Type: row.metadata?.type,
      Name: row.metadata?.fullName,
      'Last Modified By': `${row.metadata?.lastModifiedByName} (${row.metadata?.lastModifiedById})`,
      'Last Modified Date': row.metadata?.lastModifiedDate,
      'Created By': `${row.metadata?.createdByName} (${row.metadata?.createdById})`,
      CreatedDate: row.metadata?.createdDate,
      'Manageable State': row.metadata?.manageableState,
    }));
}

export function convertRowsToMapOfListMetadataResults(rows: DeployMetadataTableRow[]): Record<string, ListMetadataResult[]> {
  return rows.reduce((output: Record<string, ListMetadataResult[]>, row) => {
    if (row.metadata) {
      output[row.type] = output[row.type] || [];
      output[row.type].push(row.metadata);
    }
    return output;
  }, {});
}

/**
 * Convert deployment results into excel compatible data
 */
export function getDeployResultsExcelData(deployResults: DeployResult, deploymentUrl: string): Record<string, any[]> {
  // The data parsing from SOAP is not reliable, so we must ensure that the formats are correct
  if (deployResults.details) {
    if (deployResults.details.componentSuccesses) {
      deployResults.details.componentSuccesses = ensureArray(deployResults.details.componentSuccesses);
    }
    if (deployResults.details.componentFailures) {
      deployResults.details.componentFailures = ensureArray(deployResults.details.componentFailures);
    }

    if (deployResults.details.runTestResult) {
      if (deployResults.details.runTestResult.codeCoverage) {
        deployResults.details.runTestResult.codeCoverage = ensureArray(deployResults.details.runTestResult.codeCoverage);
        deployResults.details.runTestResult.codeCoverage.forEach((item) => {
          item.dmlInfo = ensureArray(item.dmlInfo);
          item.locationsNotCovered = ensureArray(item.locationsNotCovered);
          item.methodInfo = ensureArray(item.methodInfo);
          item.soqlInfo = ensureArray(item.soqlInfo);
        });
      }
      if (deployResults.details.runTestResult.codeCoverageWarnings) {
        deployResults.details.runTestResult.codeCoverageWarnings = ensureArray(deployResults.details.runTestResult.codeCoverageWarnings);
      }
      if (deployResults.details.runTestResult.failures) {
        deployResults.details.runTestResult.failures = ensureArray(deployResults.details.runTestResult.failures);
      }
      if (deployResults.details.runTestResult.flowCoverage) {
        deployResults.details.runTestResult.flowCoverage = ensureArray(deployResults.details.runTestResult.flowCoverage);
      }
      if (deployResults.details.runTestResult.flowCoverageWarnings) {
        deployResults.details.runTestResult.flowCoverageWarnings = ensureArray(deployResults.details.runTestResult.flowCoverageWarnings);
      }
      if (deployResults.details.runTestResult.successes) {
        deployResults.details.runTestResult.successes = ensureArray(deployResults.details.runTestResult.successes);
      }
    }
  }
  const xlsxData: Record<string, any[]> = {
    [`Summary`]: [
      ['Deployment Status URL', deploymentUrl],
      ['Id', deployResults.id],
      ['Status', deployResults.status],
      ['Success', deployResults.success],
      ['Started', getFriendlyTimestamp(deployResults.startDate)],
      ['Completed', getFriendlyTimestamp(deployResults.completedDate)],
      ['Check Only (Validate)', deployResults.checkOnly],
      ['Ignore Warnings', deployResults.ignoreWarnings],
      ['Rollback on Error', deployResults.rollbackOnError],
      ['Run Tests', deployResults.runTestsEnabled],
      ['Created By', `${deployResults.createdByName} (${deployResults.createdBy})`],
      ['Component Errors', deployResults.numberComponentErrors],
      ['Components Deployed', deployResults.numberComponentsDeployed],
      ['Components Total', deployResults.numberComponentsTotal],
      ['Test Errors', deployResults.numberTestErrors],
      ['Code Coverage Warnings', deployResults.details?.runTestResult?.codeCoverageWarnings?.length || 0],
      ['Tests Completed', deployResults.numberTestsCompleted],
      ['Tests Total', deployResults.numberTestsTotal],
    ],
    [`Successful Components`]:
      deployResults.details?.componentSuccesses
        ?.filter((item) => item.componentType)
        .map((item) => ({
          Id: item.id,
          'Api Name': decodeURIComponentSafe(item.fullName),
          Type: item.componentType,
          Success: item.success,
          Created: item.created,
          Changed: item.changed,
          Deleted: item.deleted,
          'Created Date': getFriendlyTimestamp(item.createdDate),
        })) || [],
    [`Failed Components`]:
      deployResults.details?.componentFailures?.map((item) => ({
        Id: item.id,
        'Api Name': decodeURIComponentSafe(item.fullName),
        Type: item.componentType,
        'Error Type': item.problemType,
        'Error Message': decodeURIComponentSafe(item.problem),
        Line: item.lineNumber,
        Column: item.columnNumber,
        Success: item.success,
        Created: item.created,
        Changed: item.changed,
        Deleted: item.deleted,
        'Created Date': getFriendlyTimestamp(item.createdDate),
      })) || [],
  };

  if (deployResults.details?.runTestResult) {
    if (deployResults.details.runTestResult.failures?.length) {
      xlsxData['Unit Test Failures'] = deployResults.details.runTestResult.failures.map((item) => ({
        'Class Name': item.name,
        'Method Name': item.methodName,
        time: item.time,
        Message: item.message,
        'Stack Trace': item.stackTrace,
      }));
    }
    if (deployResults.details.runTestResult.successes?.length) {
      xlsxData['Unit Tests Successes'] = deployResults.details.runTestResult.successes.map((item) => ({
        'Class Name': item.name,
        'Method Name': item.methodName,
        time: item.time,
      }));
    }
    if (deployResults.details.runTestResult.codeCoverage?.length) {
      xlsxData['Code Coverage Summary'] = deployResults.details.runTestResult.codeCoverage.map((item) => ({
        'Class Name': item.name,
        'Lines Covered': item.numLocations,
        'Lines Not Covered': item.numLocationsNotCovered,
      }));
    }
    if (deployResults.details.runTestResult.codeCoverageWarnings?.length) {
      xlsxData['Code Coverage Warnings'] = deployResults.details.runTestResult.codeCoverageWarnings.map((item) => ({
        'Class Name': item.name,
        Message: item.message,
      }));
    }
  }

  return xlsxData;
}

function getFriendlyTimestamp(value?: string) {
  if (!isString(value)) {
    return value;
  }
  return formatISO(parseISO(value));
}

/** Browser notification title for a finished deployment. A deployment the user canceled is not reported as a failure. */
export function getDeployNotificationTitle({ checkOnly, status, success }: DeployResult, label = checkOnly ? 'Validation' : 'Deployment') {
  if (status === 'Canceled') {
    return `${label} canceled`;
  }
  return success ? `${label} finished successfully` : `${label} failed`;
}

export function getNotificationMessageBody(deployResults: DeployResult, { isDelete = false }: { isDelete?: boolean } = {}) {
  const { checkOnly, numberComponentErrors, numberComponentsDeployed, numberTestsCompleted, runTestsEnabled, details, success } =
    deployResults;
  let operation = { infinitive: 'deploy', pastTense: 'deployed' };
  if (checkOnly) {
    operation = { infinitive: 'validate', pastTense: 'validated' };
  } else if (isDelete) {
    operation = { infinitive: 'delete', pastTense: 'deleted' };
  }
  let { numberTestErrors } = deployResults;
  numberTestErrors = numberTestErrors ?? 0;
  numberTestErrors = numberTestErrors + (details?.runTestResult?.codeCoverageWarnings?.length || 0);
  let output = '';
  if (success) {
    output += `${getSuccessOrFailureChar(
      'success',
      numberComponentsDeployed,
    )} ${numberComponentsDeployed.toLocaleString()} ${pluralizeFromNumber('item', numberComponentsDeployed)} ${operation.pastTense} successfully.`;
    if (runTestsEnabled) {
      output += ` ${getSuccessOrFailureChar(
        'success',
        numberTestsCompleted,
      )} ${numberTestsCompleted.toLocaleString()} unit tests succeeded.`;
    }
  } else {
    if (numberComponentErrors > 0) {
      output += `${getSuccessOrFailureChar(
        'failure',
        numberComponentErrors,
      )} ${numberComponentErrors.toLocaleString()} of ${numberComponentsDeployed.toLocaleString()} items failed to ${operation.infinitive}.`;
    }
    if (runTestsEnabled) {
      output += ` ${getSuccessOrFailureChar(
        'failure',
        numberTestErrors,
      )} ${numberTestErrors.toLocaleString()} of ${numberTestsCompleted.toLocaleString()} unit tests failed.`;
    }
  }
  return output;
}
