/* eslint-disable @typescript-eslint/no-explicit-any */
import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { TITLES } from '@jetstream/shared/constants';
import { query, sobjectOperation } from '@jetstream/shared/data';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import {
  appActionObservable,
  formatNumber,
  hasModifierKey,
  isMKey,
  recordActionModalClosedObservable$,
  setItemInSessionStorage,
  useBrowserNotifications,
  useGlobalEventHandler,
  useGoBackShortcut,
  useLocationState,
  useNonInitialEffect,
  useObservable,
  usePrimaryActionShortcut,
} from '@jetstream/shared/ui-utils';
import {
  expandFieldSetsFromColumns,
  getErrorMessage,
  getRecordIdFromAttributes,
  getSObjectNameFromAttributes,
  getSubqueryPathSegments,
  splitArrayToMaxSize,
} from '@jetstream/shared/utils';
import {
  AsyncJobNew,
  CloneEditView,
  QueryResults as IQueryResults,
  Maybe,
  SalesforceRecord,
  SobjectCollectionResponse,
  SoqlQueryFormatOptions,
} from '@jetstream/types';
import {
  AutoFullHeightContainer,
  ButtonGroupContainer,
  CampingRainIllustration,
  EmptyState,
  Grid,
  GridCol,
  Icon,
  KeyboardShortcut,
  MAX_SAVE_BATCH_SIZE,
  RecordsSaveCaptureInfo,
  RecordsSaveOptions,
  RelatedRecordsQueryTarget,
  SalesforceRecordDataTable,
  Spinner,
  Toolbar,
  ToolbarItemActions,
  ToolbarItemGroup,
  Tooltip,
  buildResultsExport,
  getAriaKeyshortcuts,
  getModifierKey,
  useConfirmation,
} from '@jetstream/ui';
import {
  QUERY_RESULTS_STORAGE_KEY,
  QueryHistory,
  QueryHistoryRef,
  fromJetstreamEvents,
  fromQueryHistoryState,
  fromQueryState,
  isAsyncJob,
  openQueryResultsInNewTab,
  useQueryRestore,
  useQueryResultsHref,
} from '@jetstream/ui-core';
import { getFlattenSubqueryFlattenedFieldMap } from '@jetstream/ui-core/shared';
import { fromAppState, googleDriveAccessState, soqlQueryFormatOptionsState, useCanPerformOperation } from '@jetstream/ui/app-state';
import { recordDataHistoryAction } from '@jetstream/ui/data-history';
import { queryHistoryDb } from '@jetstream/ui/db';
import { Query, composeQuery, formatQuery, parseQuery, stripComments } from '@jetstreamapp/soql-parser-js';
import classNames from 'classnames';
import { useAtom, useAtomValue } from 'jotai';
import isString from 'lodash/isString';
import React, { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router';
import { filter } from 'rxjs/operators';
import IncludeDeletedRecordsToggle from '../QueryOptions/IncludeDeletedRecords';
import QueryResultsAttachmentDownload, { binaryCompatibleObjects } from './QueryResultsAttachmentDownload';
import QueryResultsCopyToClipboard from './QueryResultsCopyToClipboard';
import QueryResultsDownloadButton from './QueryResultsDownloadButton';
import QueryResultsGetRecAsApexModal from './QueryResultsGetRecAsApexModal';
import QueryResultsMoreActions from './QueryResultsMoreActions';
import QueryResultsSoqlPanel from './QueryResultsSoqlPanel';
import { buildRelatedRecordsSoql, getTotalRecordCount, reorderSubqueryFields, updateRecordsInBatches } from './query-results-utils';
import { useQueryResultsFetchMetadata } from './useQueryResultsFetchMetadata';

type SourceAction = 'STANDARD' | 'ORG_CHANGE' | 'BULK_DELETE' | 'HISTORY' | 'RECORD_ACTION' | 'RECORD_BULK_ACTION' | 'MANUAL' | 'RELOAD';

const SOURCE_STANDARD: SourceAction = 'STANDARD';
const SOURCE_ORG_CHANGE: SourceAction = 'ORG_CHANGE';
const SOURCE_BULK_DELETE: SourceAction = 'BULK_DELETE';
const SOURCE_HISTORY: SourceAction = 'HISTORY';
const SOURCE_RECORD_ACTION: SourceAction = 'RECORD_ACTION';
const RECORD_BULK_ACTION: SourceAction = 'RECORD_BULK_ACTION';
const SOURCE_MANUAL: SourceAction = 'MANUAL';
const SOURCE_RELOAD: SourceAction = 'RELOAD';

export const QueryResults = React.memo(() => {
  const isMounted = useRef(true);
  // Identifies the most recent executeQuery call, so a slower earlier query (possibly for another org) cannot replace its results
  const latestQueryIdRef = useRef(0);
  const navigate = useNavigate();
  const queryHistoryRef = useRef<QueryHistoryRef>(null);
  const previousSoql = useAtomValue(fromQueryState.querySoqlState);
  const includeDeletedRecords = useAtomValue(fromQueryState.queryIncludeDeletedRecordsState);
  const [soqlQueryFormatOptions, setSoqlQueryFormatOptions] = useAtom(soqlQueryFormatOptionsState);
  const [priorSelectedOrg, setPriorSelectedOrg] = useState<string | null>(null);
  const [isTooling, setIsTooling] = useAtom(fromQueryState.isTooling);
  const location = useLocation();
  const locationState = useLocationState<{
    soql: string;
    isTooling: boolean;
    fromHistory?: boolean;
    sobject?: { name: string; label: string };
  }>();
  const [soqlPanelOpen, setSoqlPanelOpen] = useState<boolean>(false);
  // A failed query opens the SOQL panel on its own, possibly after a background re-query while the user
  // works elsewhere, so only a panel the user opened takes focus
  const [soqlPanelOpenedByUser, setSoqlPanelOpenedByUser] = useState<boolean>(true);
  const soqlPanelButtonRef = useRef<HTMLButtonElement>(null);
  const [soql, setSoql] = useState<string>('');
  const [sobject, setSobject] = useState<Maybe<string>>(null);
  const [parsedQuery, setParsedQuery] = useState<Maybe<Query>>(null);
  const [queryResults, setQueryResults] = useState<IQueryResults | null>(null);
  const [recordCount, setRecordCount] = useState<number | null>(null);
  const [records, setRecords] = useState<SalesforceRecord[] | null>(null);
  const [nextRecordsUrl, setNextRecordsUrl] = useState<Maybe<string>>(null);
  const [fields, setFields] = useState<string[] | null>(null);
  const [subqueryFields, setSubqueryFields] = useState<Maybe<Record<string, string[]>>>(null);
  const [filteredRows, setFilteredRows] = useState<SalesforceRecord[]>([]);
  const [selectedRows, setSelectedRows] = useState<SalesforceRecord[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const selectedOrg = useAtomValue(fromAppState.selectedOrgState);
  const hasPaidPlan = useAtomValue(fromAppState.hasPaidPlanState);
  const { serverUrl, defaultApiVersion, google_apiKey, google_appId, google_clientId } = useAtomValue(fromAppState.applicationCookieState);
  const { hasGoogleDriveAccess, googleShowUpgradeToPro } = useAtomValue(googleDriveAccessState);
  const skipFrontdoorLogin = useAtomValue(fromAppState.selectSkipFrontdoorAuth);
  const canWriteRecords = useCanPerformOperation('records.write');
  const canDeleteRecords = useCanPerformOperation('records.delete');
  const [totalRecordCount, setTotalRecordCount] = useState<number | null>(null);
  const bulkDeleteJob = useObservable(
    fromJetstreamEvents
      .getObservable('jobFinished')
      .pipe(filter((ev) => isAsyncJob(ev) && (ev.type === 'BulkDelete' || ev.type === 'BulkUndelete'))),
  );
  const { notifyUser } = useBrowserNotifications(serverUrl);
  const { confirm } = useConfirmation();

  const [getRecordAsApex, setGetRecordAsApex] = useState<{ record: any; sobjectName: string } | null>(null);
  const [restore] = useQueryRestore(soql, isTooling, { silent: true });

  const [allowContentDownload, setAllowContentDownload] = useState<{
    enabled: boolean;
    sobjectName: string | null;
  }>({
    enabled: false,
    sobjectName: null,
  });

  // Metadata is fetched for the fields FIELDS() returned, which are only known from the result columns
  const parsedQueryWithFieldSetsExpanded = useMemo(
    () =>
      queryResults?.parsedQuery
        ? {
            ...queryResults.parsedQuery,
            fields: expandFieldSetsFromColumns(queryResults.parsedQuery.fields, queryResults.columns?.columns),
          }
        : null,
    [queryResults],
  );
  const { fieldMetadata, fieldMetadataSubquery } = useQueryResultsFetchMetadata(selectedOrg, parsedQueryWithFieldSetsExpanded, isTooling);

  // if record modal closed and same object was specified, re-load the page
  const reloadRecordEvents = useObservable(
    recordActionModalClosedObservable$.pipe(filter(({ objectName, reloadRecords }) => !!reloadRecords && objectName === sobject)),
  );

  useNonInitialEffect(() => {
    if (reloadRecordEvents) {
      executeQuery(soql, SOURCE_RECORD_ACTION, { isTooling });
    }
  }, [reloadRecordEvents]);

  // ensure that on a page refresh, the query is restored from browser state if it exists
  useEffect(() => {
    if (locationState) {
      return;
    }
    if (isString(window.history?.state?.state?.soql)) {
      navigate('', { replace: true, state: window.history.state.state });
      return;
    }
    // Fallback: sessionStorage (same tab / extension) then localStorage (cross-tab handoff from window.open — new tabs
    // do not inherit the opener's sessionStorage).
    let potentialState: any = null;
    let handoffFromLocalStorage = false;
    try {
      const sessionRaw = sessionStorage.getItem('query');
      if (sessionRaw) {
        potentialState = JSON.parse(sessionRaw);
      }
    } catch {
      // ignore invalid session payload
    }
    if (!isString(potentialState?.soql)) {
      try {
        const localRaw = localStorage.getItem(QUERY_RESULTS_STORAGE_KEY);
        if (localRaw) {
          potentialState = JSON.parse(localRaw);
          handoffFromLocalStorage = true;
        }
      } catch {
        // ignore invalid local payload
      }
    }
    if (isString(potentialState?.soql)) {
      navigate('', { replace: true, state: potentialState });
      if (handoffFromLocalStorage) {
        try {
          localStorage.removeItem(QUERY_RESULTS_STORAGE_KEY);
        } catch {
          // ignore
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleSoqlPanel = useCallback(() => {
    setSoqlPanelOpenedByUser(true);
    setSoqlPanelOpen((isOpen) => !isOpen);
  }, []);

  const onKeydown = useCallback(
    (event: KeyboardEvent) => {
      if (hasModifierKey(event as any) && isMKey(event as any)) {
        event.stopPropagation();
        event.preventDefault();
        toggleSoqlPanel();
      }
    },
    [toggleSoqlPanel],
  );

  useGlobalEventHandler('keydown', onKeydown);

  const queryResultsHref = useQueryResultsHref();

  /** Opens the records a lookup column points at as a new query in a new tab, so the current results are kept */
  const handleQueryRelatedRecords = useCallback(
    ({ sobject, recordIds }: RelatedRecordsQueryTarget) => {
      let soql = buildRelatedRecordsSoql(sobject, recordIds, isTooling);
      try {
        soql = formatQuery(soql, soqlQueryFormatOptions);
      } catch (ex) {
        logger.warn('Unable to format related records query', ex);
      }
      openQueryResultsInNewTab(queryResultsHref, { soql, isTooling });
    },
    [isTooling, queryResultsHref, soqlQueryFormatOptions],
  );

  const executeQueryRef = useRef(executeQuery);
  executeQueryRef.current = executeQuery;

  // Cmd/Ctrl+Enter re-runs the active query when the SOQL panel is closed. When the panel is open the
  // editor's own Monaco action submits the edited value, so we skip here to avoid submitting a stale query.
  const handleRerunQuery = useCallback(() => {
    executeQueryRef.current(soql, SOURCE_MANUAL, { isTooling });
  }, [soql, isTooling]);
  usePrimaryActionShortcut(handleRerunQuery, { disabled: loading || soqlPanelOpen });

  // Cmd/Ctrl+Shift+Enter returns to the query builder, carrying the current SOQL back with it.
  const handleGoBackToQueryBuilder = useCallback(() => {
    navigate({ pathname: APP_ROUTES.QUERY.ROUTE, search: APP_ROUTES.QUERY.SEARCH_PARAM }, { state: { soql } });
  }, [navigate, soql]);
  useGoBackShortcut(handleGoBackToQueryBuilder);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (queryResults?.queryResults?.records) {
      document.title = `${formatNumber(queryResults.queryResults.records.length)} Records ${TITLES.BAR_JETSTREAM}`;
    } else {
      document.title = TITLES.QUERY;
    }
  }, [queryResults]);

  useEffect(() => {
    if (bulkDeleteJob && executeQuery && soql) {
      executeQuery(soql, SOURCE_BULK_DELETE, { isTooling });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bulkDeleteJob]);

  // Ensure that the query is updated in the browser history any time it changes
  useNonInitialEffect(() => {
    if (soql) {
      window.history.replaceState({ state: { soql, isTooling } }, '');
    }
  }, [isTooling, soql]);

  useEffect(() => {
    logger.log({ location });
    if (locationState && locationState.soql) {
      setSoql(locationState.soql);
      setIsTooling(locationState.isTooling ? true : false);

      try {
        const parsedQuery = parseQuery(locationState.soql);
        setParsedQuery(parsedQuery);
      } catch (ex) {
        logger.warn('Could not parse query from location state', locationState.soql, getErrorMessage(ex));
      }

      executeQuery(locationState.soql, locationState.fromHistory ? SOURCE_HISTORY : SOURCE_STANDARD, {
        isTooling: !!locationState.isTooling,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location]);

  useEffect(() => {
    if (priorSelectedOrg && selectedOrg && selectedOrg.uniqueId !== priorSelectedOrg) {
      setPriorSelectedOrg(selectedOrg.uniqueId);
      executeQuery(soql, SOURCE_ORG_CHANGE, { forceRestore: true, isTooling });
    } else {
      setPriorSelectedOrg(selectedOrg.uniqueId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedOrg]);

  async function saveQueryHistory(soql: string, sObject: string, tooling: boolean, totalSize: number) {
    let sObjectLabel: string | undefined = undefined;
    // if object name did not change since last query, use data from location
    if (locationState?.sobject) {
      if (locationState.sobject.name === sObject) {
        sObjectLabel = locationState.sobject.label;
      }
    }
    if (soql && sObject) {
      try {
        await queryHistoryDb.saveQueryHistoryItem(selectedOrg, soql, sObject, {
          sObjectLabel,
          isTooling: tooling,
          incrementRunCount: true,
          // Big objects report -1 because Salesforce does not count them
          recordCount: totalSize >= 0 ? totalSize : undefined,
        });
      } catch (ex) {
        logger.warn(ex);
      }
    }
  }

  async function handleSaveSoqlQueryFormatOptions(options: SoqlQueryFormatOptions): Promise<void> {
    setSoqlQueryFormatOptions(options);
    try {
      setSoql(formatQuery(soql, options));
    } catch {
      // Ignore format errors for invalid SOQL
    }
    fromJetstreamEvents.emit({ type: 'saveSoqlQueryFormatOptions', payload: { value: options } });
  }

  async function executeQuery(
    soqlQuery: string,
    source: SourceAction,
    options: {
      forceRestore?: boolean;
      isTooling: boolean;
    },
  ) {
    const forceRestore = options.forceRestore ?? false;
    const tooling = options.isTooling;
    const queryId = ++latestQueryIdRef.current;
    const isLatestQuery = () => isMounted.current && latestQueryIdRef.current === queryId;
    try {
      setLoading(true);
      if (soql !== soqlQuery) {
        setSoql(soqlQuery);
      }
      if (isTooling !== tooling) {
        setIsTooling(tooling);
      }
      setRecords(null);
      setRecordCount(null);
      setFields(null);
      setSubqueryFields(null);
      // The table only reports its rows while it is rendered, which it is not when this query fails or returns no records
      setSelectedRows([]);
      setFilteredRows([]);
      const results = await query(selectedOrg, stripComments(soqlQuery), tooling, !tooling && includeDeletedRecords);
      if (!isLatestQuery()) {
        return;
      }
      setParsedQuery(results.parsedQuery);
      setQueryResults(results);
      setNextRecordsUrl(results.queryResults.nextRecordsUrl);
      setRecordCount(getTotalRecordCount(results.queryResults, results.queryResults.records));
      setRecords(results.queryResults.records);
      setSubqueryFields(getFlattenSubqueryFlattenedFieldMap(results.parsedQuery, results.columns?.columns));
      // Matching ReactRouter state format
      window.history.replaceState({ state: { soql: soqlQuery, isTooling: tooling } }, '');
      setItemInSessionStorage('query', JSON.stringify({ soql: soqlQuery, isTooling: tooling }));

      setTotalRecordCount(results.queryResults.totalSize);
      setErrorMessage(null);

      notifyUser(`Your query is finished`, {
        body: `${results.queryResults.totalSize.toLocaleString()} total records`,
        tag: 'query',
      });

      handleDownloadContentConfig(results);

      if (forceRestore || previousSoql !== soqlQuery) {
        restore(soqlQuery, tooling);
      }

      const sobjectName = results.parsedQuery?.sObject || results.columns?.entityName;
      if (sobjectName) {
        // this is async, but don't block on results
        saveQueryHistory(soqlQuery, sobjectName, tooling, results.queryResults.totalSize).catch((ex) =>
          logger.warn('Error saving query history', ex),
        );
      }
      setSobject(sobjectName);
    } catch (ex) {
      if (!isLatestQuery()) {
        return;
      }
      logger.warn('ERROR', ex);
      setErrorMessage(getErrorMessage(ex));
      setSoqlPanelOpenedByUser(false);
      setSoqlPanelOpen(true);
      notifyUser(`Your query failed`, {
        body: getErrorMessage(ex),
        tag: 'query',
      });
      setSobject(null);
      setParsedQuery(null);
    } finally {
      if (isLatestQuery()) {
        setLoading(false);
      }
    }
  }

  /**
   * Enable content downloads for allowed objects
   * This is evaluated after each query
   */
  function handleDownloadContentConfig(results: IQueryResults<any>) {
    // Configure file download content
    if (results.parsedQuery?.sObject && binaryCompatibleObjects.has(results.parsedQuery.sObject.toLowerCase())) {
      setAllowContentDownload({ enabled: true, sobjectName: results.parsedQuery.sObject });
    } else {
      if (allowContentDownload.enabled) {
        setAllowContentDownload({ enabled: false, sobjectName: null });
      }
    }
  }

  /**
   * `results.queryResults.records` is the complete record set, not just the page that was fetched - the table
   * merges pages by record identity (a parent whose child records were truncated can be returned again), so
   * appending here would duplicate any record that came back more than once.
   */
  function handleLoadMore(results: IQueryResults<any>) {
    if (isMounted.current) {
      const allRecords = results.queryResults.records;
      setNextRecordsUrl(results.queryResults.nextRecordsUrl);
      setRecordCount(getTotalRecordCount(results.queryResults, allRecords));
      setTotalRecordCount(getTotalRecordCount(results.queryResults, allRecords));
      setRecords(allRecords);
    }
  }

  function hasRecords() {
    return !loading && !errorMessage && !!records?.length;
  }

  function handleCloneEditView(record: any, action: CloneEditView) {
    const recordId = record.Id || getRecordIdFromAttributes(record);
    const sobjectName = getSObjectNameFromAttributes(record);
    switch (action) {
      case 'clone':
        appActionObservable.next({ action: 'CLONE_RECORD', payload: { recordId } });
        break;
      case 'create':
        appActionObservable.next({ action: 'CREATE_RECORD', payload: { objectName: sobjectName } });
        break;
      case 'edit':
        appActionObservable.next({ action: 'EDIT_RECORD', payload: { recordId } });
        break;
      case 'view':
        appActionObservable.next({ action: 'VIEW_RECORD', payload: { recordId } });
        break;
    }
  }

  /**
   * Save inline edits. Results must come back in submit order (the caller zips them to the edited rows by
   * index), which both the parallel and the serial path preserve.
   */
  async function handleUpdateRecords(
    modifiedRecords: any[],
    { batchSize, serialMode, bypassDuplicateRules }: RecordsSaveOptions,
  ): Promise<SobjectCollectionResponse> {
    const type = sobject || modifiedRecords?.[0]?.attributes?.type;
    if (!type) {
      return [];
    }
    return updateRecordsInBatches(
      splitArrayToMaxSize(modifiedRecords, Math.min(Math.max(batchSize, 1), MAX_SAVE_BATCH_SIZE)),
      (records) => sobjectOperation(selectedOrg, type, 'update', { records }, { allOrNone: false, bypassDuplicateRules }),
      { serialMode },
    );
  }

  /**
   * Record an inline table edit save to Data History. Fire-and-forget — `recordDataHistoryAction` self-gates
   * and never throws, so it must not gate the grid's post-save state. The edited/prior/results snapshots are
   * pre-built by the table (before it mutates its rows) via the shared export builders.
   */
  function handleRecordsSaveCapture(info: RecordsSaveCaptureInfo) {
    const type = sobject || undefined;
    const { editedRecords, priorRecords, saveOptions, results, errorMessage } = info;
    // No `results` means the save call itself threw — record the attempt as failed for every record
    const total = results?.length ?? editedRecords.data.length;
    const successCount = results?.filter(({ success }) => success).length ?? 0;
    void recordDataHistoryAction({
      org: selectedOrg,
      source: 'query-table-edit',
      operation: 'update',
      api: 'collections',
      sobjects: type ? [type] : [],
      config: { numRecords: total, header: editedRecords.header, bypassDuplicateRules: saveOptions.bypassDuplicateRules },
      inputSource: { type: 'inline' },
      request: { header: editedRecords.header, edited: editedRecords.data, prior: priorRecords.data },
      results: results ? buildResultsExport(editedRecords, results).data : { error: errorMessage },
      counts: { total, success: successCount, failure: total - successCount },
      status: results ? undefined : 'failed',
      errorMessage,
    });
  }

  async function handleDelete(record?: SalesforceRecord) {
    const label = record.Name || record.Id || getRecordIdFromAttributes(record);
    await confirm({
      content: (
        <div className="slds-m-around_medium">
          <p className="slds-align_absolute-center slds-m-bottom_small">
            <span>
              Are you sure you want to <span className="slds-text-color_destructive slds-p-left_xx-small">delete {label}</span>?
            </span>
          </p>
          <p>
            <strong>This record will be deleted from Salesforce.</strong> If you want to recover deleted records you can use the Salesforce
            recycle bin.
          </p>
        </div>
      ),
      header: 'Confirm Delete',
      confirmText: 'Delete',
      cancelText: 'Cancel',
    })
      .then(() => {
        const jobs: AsyncJobNew[] = [
          {
            type: 'BulkDelete',
            title: `Delete Record - ${label}`,
            org: selectedOrg,
            meta: { records: [record] },
          },
        ];
        fromJetstreamEvents.emit({ type: 'newJob', payload: jobs });
      })
      .catch((ex) => {
        logger.info(ex);
        // user canceled
      });
  }

  async function handleUndelete(record?: SalesforceRecord) {
    const label = record.Name || record.Id || getRecordIdFromAttributes(record);
    await confirm({
      content: (
        <div className="slds-m-around_medium">
          <p className="slds-align_absolute-center slds-m-bottom_small">
            <span>
              Are you sure you want to restore the record: <strong>{label}</strong> from the Recycle Bin?
            </span>
          </p>
        </div>
      ),
      header: 'Confirm Restore',
      confirmText: 'Restore',
      cancelText: 'Cancel',
    })
      .then(() => {
        const jobs: AsyncJobNew[] = [
          {
            type: 'BulkUndelete',
            title: `Restore Record - ${label}`,
            org: selectedOrg,
            meta: { records: [record] },
          },
        ];
        fromJetstreamEvents.emit({ type: 'newJob', payload: jobs });
      })
      .catch((ex) => {
        logger.info(ex);
        // user canceled
      });
  }

  function handleGetAsApex(record: any) {
    setGetRecordAsApex({
      record,
      sobjectName: getSObjectNameFromAttributes(record),
    });
  }

  function handleGetAsApexClose() {
    setGetRecordAsApex(null);
  }

  function handleRestoreFromHistory(soql: string, isTooling = false) {
    navigate(APP_ROUTES.QUERY.ROUTE, { state: { soql, isTooling, fromHistory: true } });
  }

  function handleCreateNewRecord() {
    if (queryResults?.parsedQuery?.sObject) {
      appActionObservable.next({ action: 'CREATE_RECORD', payload: { objectName: queryResults.parsedQuery.sObject } });
    }
  }

  /**
   * Called by the data table when query results load (fields in current order) and when the user reorders columns.
   * Only a genuine reorder should recompose the query - recomposing on load would replace the authored
   * query, dropping comments and formatting since comments are not represented in the parsed query.
   *
   * The column order param is intentionally ignored: it is a permutation relative to the column order at load
   * time, which goes stale after the first reorder because parsedQuery is updated on every reorder.
   */
  function handleFieldsChanged(newFields: string[], _columnOrder: number[]) {
    try {
      const previousFields = fields;
      setFields(newFields);
      // No previous fields means this is the emission for freshly loaded results (executeQuery resets fields)
      if (!previousFields?.length || !newFields?.length || !parsedQuery?.fields || !Array.isArray(parsedQuery.fields)) {
        return;
      }
      // FIELDS() is one entry in the query but many columns, so a reorder lists the columns it expanded to
      const parsedQueryFields = expandFieldSetsFromColumns(parsedQuery.fields, queryResults?.columns?.columns);
      const previousIndexByField = new Map(previousFields.map((field, index) => [field, index]));
      const isSameFieldSet = previousFields.length === newFields.length && newFields.every((field) => previousIndexByField.has(field));
      const isSameOrder = isSameFieldSet && newFields.every((field, index) => field === previousFields[index]);
      // Bail unless this is a true reorder of columns that map 1:1 onto the parsed query fields
      if (!isSameFieldSet || isSameOrder || parsedQueryFields.length !== previousFields.length) {
        return;
      }
      const reorderedParsedFields = newFields
        .map((field) => previousIndexByField.get(field))
        .filter((index): index is number => index != null)
        .map((index) => parsedQueryFields[index]);
      const newParsedQuery = {
        ...parsedQuery,
        fields: reorderedParsedFields,
      };
      setParsedQuery(newParsedQuery);
      setSoql(composeQuery(newParsedQuery, { format: true, formatOptions: soqlQueryFormatOptions }));
    } catch (ex) {
      logger.warn('Error setting query after fields changed', getErrorMessage(ex));
    }
  }

  /**
   * Reorder the fields of a single subquery, which may itself be nested within another subquery.
   *
   * The subquery is located by walking its relationship path rather than by column position — the flattened
   * column list only lines up with parsedQuery.fields at the top level, and not at all once TYPEOF or FIELDS()
   * expansion is involved.
   */
  function handleSubqueryFieldsChanged(relationshipPath: string, newFields: string[], columnOrder: number[]) {
    try {
      if (!newFields?.length || !parsedQuery?.fields || !Array.isArray(parsedQuery.fields)) {
        return;
      }
      const reorderedFields = reorderSubqueryFields(
        expandFieldSetsFromColumns(parsedQuery.fields, queryResults?.columns?.columns),
        getSubqueryPathSegments(relationshipPath),
        columnOrder,
      );
      if (!reorderedFields) {
        return;
      }
      const newParsedQuery = { ...parsedQuery, fields: reorderedFields };
      setParsedQuery(newParsedQuery);

      setSoql(composeQuery(newParsedQuery, { format: true, formatOptions: soqlQueryFormatOptions }));
    } catch (ex) {
      logger.warn('Error setting query after fields changed (Subquery)', getErrorMessage(ex));
    }
  }

  function handleOpenHistory(type: fromQueryHistoryState.QueryHistoryType) {
    queryHistoryRef.current?.open(type);
  }

  return (
    <div data-testid="query-results-page">
      {getRecordAsApex && (
        <QueryResultsGetRecAsApexModal
          org={selectedOrg}
          records={[getRecordAsApex.record]}
          sobjectName={getRecordAsApex.sobjectName}
          onClose={handleGetAsApexClose}
        />
      )}
      <Toolbar>
        <ToolbarItemGroup>
          <Tooltip
            openDelay={500}
            content={
              <div className="slds-p-bottom_small">
                <KeyboardShortcut inverse keys={[getModifierKey(), 'shift', 'enter']} />
              </div>
            }
          >
            <Link
              className="slds-button slds-button_brand"
              to={{ pathname: APP_ROUTES.QUERY.ROUTE, search: APP_ROUTES.QUERY.SEARCH_PARAM }}
              state={{ soql }}
              aria-keyshortcuts={getAriaKeyshortcuts([getModifierKey(), 'shift', 'enter'])}
            >
              <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
              Back
            </Link>
          </Tooltip>
          <ButtonGroupContainer>
            <button
              ref={soqlPanelButtonRef}
              className={classNames('slds-button collapsible-button collapsible-button-md slds-button_first', {
                'slds-button_neutral': !soqlPanelOpen,
                'slds-button_brand': soqlPanelOpen,
              })}
              title="View or manually edit SOQL query (ctrl/command + m)"
              onClick={toggleSoqlPanel}
            >
              <Icon type="utility" icon="component_customization" className="slds-button__icon slds-button__icon_left" omitContainer />
              <span>SOQL Query</span>
            </button>
            <Tooltip
              openDelay={500}
              content={
                // The tooltip replaces the button's title, which would have shown as a second tooltip
                <div className="slds-p-bottom_small">
                  <p className="slds-m-bottom_x-small">Re-run the current query</p>
                  <KeyboardShortcut inverse keys={[getModifierKey(), 'enter']} />
                </div>
              }
            >
              {/* slds-button_middle: the tooltip wrapper hides this button's place in the group from the
                  child-position selectors, which would give it a second divider border */}
              <button
                className="slds-button slds-button_neutral slds-button_middle collapsible-button collapsible-button-md"
                onClick={() => executeQuery(soql, SOURCE_RELOAD, { isTooling })}
                disabled={!!(loading || errorMessage)}
                aria-keyshortcuts={getAriaKeyshortcuts([getModifierKey(), 'enter'])}
              >
                <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
                <span>Reload</span>
              </button>
            </Tooltip>
            <QueryHistory ref={queryHistoryRef} embedded selectedOrg={selectedOrg} onRestore={handleRestoreFromHistory} />
          </ButtonGroupContainer>
        </ToolbarItemGroup>
        <ToolbarItemActions>
          {/* FIXME: strongly type me! */}
          {!isTooling && (
            <QueryResultsMoreActions
              selectedOrg={selectedOrg}
              sObject={sobject}
              parsedQuery={parsedQuery}
              disabled={loading}
              records={records || []}
              filteredRows={filteredRows}
              selectedRows={selectedRows}
              totalRecordCount={totalRecordCount || 0}
              includeDeletedRecords={includeDeletedRecords}
              refreshRecords={() => executeQuery(soql, SOURCE_RELOAD, { isTooling })}
              onCreateNewRecord={handleCreateNewRecord}
            />
          )}
          <QueryResultsCopyToClipboard
            className="collapsible-button collapsible-button-md"
            hasRecords={hasRecords()}
            fields={fields || []}
            records={records || []}
            filteredRows={filteredRows}
            selectedRows={selectedRows}
          />
          <QueryResultsDownloadButton
            selectedOrg={selectedOrg}
            sObject={sobject}
            soql={soql}
            columns={queryResults?.columns?.columns || []}
            disabled={!hasRecords()}
            isTooling={isTooling}
            nextRecordsUrl={nextRecordsUrl}
            fields={fields || []}
            subqueryFields={subqueryFields}
            records={records || []}
            filteredRows={filteredRows}
            selectedRows={selectedRows}
            totalRecordCount={totalRecordCount || 0}
          />
        </ToolbarItemActions>
      </Toolbar>
      <div className="slds-grid">
        <QueryResultsSoqlPanel
          soql={soql}
          soqlQueryFormatOptions={soqlQueryFormatOptions}
          isTooling={isTooling}
          isOpen={soqlPanelOpen}
          selectedOrg={selectedOrg}
          sObject={allowContentDownload.sobjectName || ''}
          returnFocusTo={soqlPanelButtonRef}
          focusOnOpen={soqlPanelOpenedByUser}
          onClosed={() => setSoqlPanelOpen(false)}
          executeQuery={(soql, tooling) => executeQuery(soql, SOURCE_MANUAL, { isTooling: tooling })}
          onOpenHistory={handleOpenHistory}
          onSaveSoqlQueryFormatOptions={handleSaveSoqlQueryFormatOptions}
        />
        <AutoFullHeightContainer
          className="slds-scrollable bg-white"
          bottomBuffer={10}
          css={css`
            width: 100%;
          `}
        >
          {loading && <Spinner />}
          {/* this only shows content if allowContentDownload.enabled is true  */}
          <Grid className="slds-m-left_small">
            <QueryResultsAttachmentDownload
              selectedOrg={selectedOrg}
              enabled={allowContentDownload.enabled}
              sobjectName={allowContentDownload.sobjectName}
              selectedRecords={selectedRows}
              hasRecords={!loading && !errorMessage && !!records?.length && !!recordCount}
              hasPaidPlan={hasPaidPlan}
            />
          </Grid>
          {errorMessage && (
            <div className="slds-m-around_medium slds-box slds-text-color_error">
              <div className="slds-inline_icon_text slds-grid">
                <Icon
                  type="utility"
                  icon="error"
                  className="slds-icon slds-icon_x-small slds-m-right--small slds-icon-text-error"
                  containerClassname="slds-icon_container slds-icon-utility-error"
                />
                <div className="slds-col slds-align-middle">
                  There is an error with your query. Either <NavLink to="/query">go back</NavLink> to the query builder or manually adjust
                  your query.
                </div>
              </div>
              <pre
                // Keeps the line breaks and caret alignment of SOQL errors while wrapping messages wider than the page
                css={css`
                  white-space: pre-wrap;
                  overflow-wrap: anywhere;
                `}
              >
                <code>{errorMessage}</code>
              </pre>
            </div>
          )}
          {!!(!loading && !errorMessage && !records?.length && !recordCount) && (
            <Fragment>
              <Grid className="slds-p-around_xx-small">
                <GridCol extraProps={{ dir: 'rtl' }} bump="left">
                  <IncludeDeletedRecordsToggle />
                </GridCol>
              </Grid>
              <EmptyState
                size="large"
                headline="There are no records matching your query"
                subHeading={canWriteRecords ? 'Go back and adjust your query or create a new record.' : 'Go back and adjust your query.'}
                illustration={<CampingRainIllustration />}
              >
                <Link className="slds-button slds-button_brand" to=".." state={{ soql }}>
                  <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
                  Go Back
                </Link>
                {canWriteRecords && queryResults?.parsedQuery?.sObject && (
                  <button className="slds-button slds-button_neutral slds-m-left_small" onClick={handleCreateNewRecord}>
                    Create a new record
                  </button>
                )}
              </EmptyState>
            </Fragment>
          )}
          {!!(!loading && !errorMessage && !records?.length && recordCount) && (
            <div className="slds-col slds-text-heading_small slds-p-around_medium">
              Record Count: <strong>{recordCount}</strong>
            </div>
          )}
          {!!(records && !!records.length) && (
            <SalesforceRecordDataTable
              org={selectedOrg}
              hasGoogleDriveAccess={hasGoogleDriveAccess}
              googleShowUpgradeToPro={googleShowUpgradeToPro}
              defaultApiVersion={defaultApiVersion}
              google_apiKey={google_apiKey}
              google_appId={google_appId}
              google_clientId={google_clientId}
              isTooling={isTooling}
              serverUrl={serverUrl}
              skipFrontdoorLogin={skipFrontdoorLogin}
              queryResults={queryResults}
              fieldMetadata={fieldMetadata}
              fieldMetadataSubquery={fieldMetadataSubquery}
              summaryHeaderRightContent={
                <div dir="rtl">
                  <IncludeDeletedRecordsToggle />
                </div>
              }
              onSelectionChanged={setSelectedRows}
              onFields={handleFieldsChanged}
              onSubqueryFieldReorder={handleSubqueryFieldsChanged}
              onFilteredRowsChanged={setFilteredRows}
              onLoadMoreRecords={handleLoadMore}
              onQueryRelatedRecords={handleQueryRelatedRecords}
              onRecordsSaveCapture={handleRecordsSaveCapture}
              onEdit={(record) => {
                handleCloneEditView(record, 'edit');
              }}
              onClone={(record) => {
                handleCloneEditView(record, 'clone');
              }}
              onView={(record) => {
                handleCloneEditView(record, 'view');
              }}
              onUpdateRecords={handleUpdateRecords}
              onDelete={(record) => {
                handleDelete(record);
              }}
              onUndelete={(record) => {
                handleUndelete(record);
              }}
              onGetAsApex={(record) => {
                handleGetAsApex(record);
              }}
              onReloadQuery={() => executeQuery(soql, RECORD_BULK_ACTION, { isTooling })}
              canWriteRecords={canWriteRecords}
              canDeleteRecords={canDeleteRecords}
            />
          )}
        </AutoFullHeightContainer>
      </div>
    </div>
  );
});

export default QueryResults;
