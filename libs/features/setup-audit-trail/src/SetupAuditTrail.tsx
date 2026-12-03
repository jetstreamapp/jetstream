import { MIME_TYPES, TITLES } from '@jetstream/shared/constants';
import { queryAll } from '@jetstream/shared/data';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { getFilename, prepareCsvFile, saveFile, tracker, useTitle } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { SalesforceOrgUi } from '@jetstream/types';
import {
  ComboboxWithItems,
  Grid,
  Icon,
  Page,
  PageHeader,
  PageHeaderActions,
  PageHeaderRow,
  PageHeaderTitle,
  ScopedNotification,
  SearchInput,
  ShowingCountStatus,
  Spinner,
} from '@jetstream/ui';
import { selectedOrgState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { FunctionComponent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SETUP_AUDIT_TRAIL_ALL, SetupAuditTrailRecord, SetupAuditTrailRow } from './setup-audit-trail.types';
import {
  DATE_RANGE_ITEMS,
  EXPORT_HEADER,
  filterRows,
  getCounts,
  getExportRecords,
  getFilterItemId,
  getFilterItems,
  getFilterValue,
  getSetupAuditTrailQuery,
  keepFilterIfPresent,
  toRow,
} from './setup-audit-trail.utils';
import SetupAuditTrailTable from './SetupAuditTrailTable';

const HEIGHT_BUFFER = 170;
const DEFAULT_DAYS = 30;

export interface SetupAuditTrailProps {}

export const SetupAuditTrail: FunctionComponent<SetupAuditTrailProps> = () => {
  useTitle(TITLES.SETUP_AUDIT_TRAIL);
  const selectedOrg = useAtomValue(selectedOrgState);
  // The date range is how the user likes to look at the trail, so it outlives a switch to another org
  const [days, setDays] = useState<number>(DEFAULT_DAYS);

  // Everything else (rows, toolbar and column filters) describes one org's trail, and starts over with the next
  return <SetupAuditTrailForOrg key={selectedOrg.uniqueId} selectedOrg={selectedOrg} days={days} onDaysChange={setDays} />;
};

interface SetupAuditTrailForOrgProps {
  selectedOrg: SalesforceOrgUi;
  days: number;
  onDaysChange: (days: number) => void;
}

const SetupAuditTrailForOrg: FunctionComponent<SetupAuditTrailForOrgProps> = ({ selectedOrg, days, onDaysChange }) => {
  /**
   * The org object is replaced whenever the list of orgs is refetched (e.g. after editing an org's label), which must not
   * restart a load, so the load reads the latest object through this ref. This component is keyed on the org's id.
   */
  const selectedOrgRef = useRef(selectedOrg);
  const abortController = useRef<AbortController | null>(null);
  const [loading, setLoading] = useState(true);
  const [progress, setProgress] = useState<{ fetched: number; total: number } | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [rows, setRows] = useState<SetupAuditTrailRow[]>([]);
  /** Rows after the table's own column filters and sorting, which is what the count and download reflect */
  const [visibleRows, setVisibleRows] = useState<readonly SetupAuditTrailRow[]>([]);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [user, setUser] = useState(SETUP_AUDIT_TRAIL_ALL);
  const [section, setSection] = useState(SETUP_AUDIT_TRAIL_ALL);
  const [searchText, setSearchText] = useState('');
  /** Bumped to remount the table, which is the only way to clear its column filters */
  const [tableResetCount, setTableResetCount] = useState(0);

  useEffect(() => {
    selectedOrgRef.current = selectedOrg;
  }, [selectedOrg]);

  /**
   * Callers put the page into its loading state first, so this only sets state once a response arrives and can be
   * started from an effect.
   */
  const fetchRows = useCallback(async () => {
    // Cancel the request this one supersedes (date range changed or Reload clicked) so it stops paging
    abortController.current?.abort();
    const controller = new AbortController();
    abortController.current = controller;
    const { signal } = controller;
    try {
      const { queryResults } = await queryAll<SetupAuditTrailRecord>(
        selectedOrgRef.current,
        getSetupAuditTrailQuery(days),
        false,
        false,
        (fetched, total) => {
          if (!signal.aborted) {
            setProgress({ fetched, total });
          }
        },
        signal,
      );
      if (!signal.aborted) {
        const newRows = queryResults.records.map(toRow);
        setRows(newRows);
        setHasLoaded(true);
        // A selection missing from the new rows would hide every row while its combobox shows the placeholder
        setUser((currentUser) => keepFilterIfPresent(newRows, 'userKey', currentUser));
        setSection((currentSection) => keepFilterIfPresent(newRows, 'section', currentSection));
      }
    } catch (ex) {
      if (!signal.aborted) {
        tracker.error('Error loading setup audit trail', ex);
        setErrorMessage(getErrorMessage(ex));
      }
    } finally {
      if (!signal.aborted) {
        setLoading(false);
        setProgress(null);
      }
    }
  }, [days]);

  useEffect(() => {
    fetchRows();
    return () => {
      abortController.current?.abort();
    };
  }, [fetchRows]);

  const users = useMemo(() => getCounts(rows, 'userKey'), [rows]);
  const sections = useMemo(() => getCounts(rows, 'section'), [rows]);
  const userItems = useMemo(() => getFilterItems(users, 'All users'), [users]);
  const sectionItems = useMemo(() => getFilterItems(sections, 'All sections'), [sections]);
  const filteredRows = useMemo(() => filterRows(rows, { user, section, searchText }), [rows, user, section, searchText]);
  const hasToolbarFilters = !!(user || section || searchText);
  // Column filters are the only thing that can make the table show fewer rows than it was given
  const hasFilters = hasToolbarFilters || visibleRows.length < filteredRows.length;

  const showEmptyState = hasLoaded && !rows.length && !loading;
  const tableRecalculateKey = `${!!(loading && progress)}-${!!errorMessage}-${showEmptyState}-${hasFilters}`;

  function handleDownload() {
    const blob = prepareCsvFile(getExportRecords(visibleRows), EXPORT_HEADER, { escapeFormulae: true });
    saveFile(blob, `${getFilename(selectedOrg, ['setup-audit-trail'])}.csv`, MIME_TYPES.CSV);
  }

  function startLoading() {
    setLoading(true);
    setErrorMessage(null);
    setProgress(null);
  }

  function handleReload() {
    startLoading();
    fetchRows();
  }

  // Rows from another date range must not be shown (or downloaded) under the new range, even if its load fails
  function handleDaysChange(newDays: number) {
    // The combobox reports reselecting the current range too, which would clear the rows without reloading them
    if (newDays === days) {
      return;
    }
    startLoading();
    setRows([]);
    setHasLoaded(false);
    // The new range recreates fetchRows, and the effect starts the load
    onDaysChange(newDays);
  }

  function clearFilters() {
    setUser(SETUP_AUDIT_TRAIL_ALL);
    setSection(SETUP_AUDIT_TRAIL_ALL);
    setSearchText('');
    setTableResetCount((count) => count + 1);
  }

  return (
    <Page testId="setup-audit-trail-page">
      <PageHeader>
        <PageHeaderRow>
          <PageHeaderTitle
            icon={{ type: 'standard', icon: 'asset_audit' }}
            label="Setup Audit Trail"
            docsPath={APP_ROUTES.SETUP_AUDIT_TRAIL.DOCS}
          />
          <PageHeaderActions colType="actions" buttonType="separate">
            <button className="slds-button slds-button_neutral" onClick={handleReload} disabled={loading}>
              <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
              Reload
            </button>
            <button className="slds-button slds-button_brand" onClick={handleDownload} disabled={loading || !visibleRows.length}>
              <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
              Download CSV
            </button>
          </PageHeaderActions>
        </PageHeaderRow>
        <PageHeaderRow>
          <Grid className="slds-grid_vertical-align-end slds-gutters_x-small slds-wrap" verticalAlign="end">
            <div className="slds-m-right_small" css={{ minWidth: 180 }}>
              <ComboboxWithItems
                comboboxProps={{ label: 'Date Range' }}
                items={DATE_RANGE_ITEMS}
                selectedItemId={String(days)}
                onSelected={(item) => handleDaysChange(Number(item.id))}
              />
            </div>
            <div className="slds-m-right_small" css={{ minWidth: 220 }}>
              <ComboboxWithItems
                comboboxProps={{ label: 'User', placeholder: 'All users', disabled: !rows.length, itemLength: 7 }}
                items={userItems}
                selectedItemId={getFilterItemId(user)}
                onSelected={(item) => setUser(getFilterValue(item.id))}
              />
            </div>
            <div className="slds-m-right_small" css={{ minWidth: 220 }}>
              <ComboboxWithItems
                comboboxProps={{ label: 'Section', placeholder: 'All sections', disabled: !rows.length, itemLength: 7 }}
                items={sectionItems}
                selectedItemId={getFilterItemId(section)}
                onSelected={(item) => setSection(getFilterValue(item.id))}
              />
            </div>
            <div className="slds-grow slds-m-right_small">
              <SearchInput
                id="setup-audit-trail-search"
                ariaLabel="Search description, action, section, user, delegate user and namespace"
                placeholder="Search changes"
                value={searchText}
                disabled={!rows.length}
                onChange={setSearchText}
              />
            </div>
            {hasFilters && (
              <button className="slds-button" onClick={clearFilters}>
                Clear filters
              </button>
            )}
          </Grid>
        </PageHeaderRow>
        <PageHeaderRow>
          <div className="slds-col_bump-left" css={{ minHeight: 19 }}>
            {hasLoaded && <ShowingCountStatus filteredCount={visibleRows.length} totalCount={rows.length} singularNoun="change" />}
          </div>
        </PageHeaderRow>
      </PageHeader>
      <div className="slds-p-horizontal_x-small slds-is-relative">
        {loading && <Spinner />}
        {loading && progress && (
          <p className="slds-text-color_weak slds-p-around_x-small" role="status">
            Loaded {progress.fetched.toLocaleString()} of {progress.total.toLocaleString()} changes…
          </p>
        )}
        {errorMessage && (
          <ScopedNotification theme="error" className="slds-m-around_x-small">
            There was a problem loading the audit trail: {errorMessage}
          </ScopedNotification>
        )}
        {showEmptyState && (
          <ScopedNotification theme="info" className="slds-m-around_x-small">
            No setup changes were recorded in this date range.
          </ScopedNotification>
        )}
        <SetupAuditTrailTable
          key={tableResetCount}
          rows={filteredRows}
          heightBuffer={HEIGHT_BUFFER}
          recalculateKey={tableRecalculateKey}
          onSortedAndFilteredRowsChange={setVisibleRows}
        />
      </div>
    </Page>
  );
};

export default SetupAuditTrail;
