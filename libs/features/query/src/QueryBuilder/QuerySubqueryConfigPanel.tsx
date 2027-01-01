import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { fetchFields, getListItemsFromFieldWithRelatedItems, sortQueryFields, unFlattenedListItemsById } from '@jetstream/shared/ui-utils';
import { groupByFlat } from '@jetstream/shared/utils';
import { ExpressionType, Field, ListItem, QueryFields, QueryOrderByClause, SalesforceOrgUi } from '@jetstream/types';
import { ariaDisabledButtonProps, Panel, Spinner } from '@jetstream/ui';
import { fromQueryState } from '@jetstream/ui-core';
import { getSubqueryFieldBaseKey, removeInFlightQueryFields } from '@jetstream/ui-core/shared';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import isEmpty from 'lodash/isEmpty';
import { Fragment, FunctionComponent, useCallback, useEffect, useMemo, useState } from 'react';
import QueryFilter from '../QueryOptions/QueryFilter';
import QueryLimit from '../QueryOptions/QueryLimit';
import QueryOrderBy from '../QueryOptions/QueryOrderBy';

export interface QuerySubqueryConfigPanelProps {
  org: SalesforceOrgUi;
  relationshipPath: string;
  childSObject: string;
  isOpen: boolean;
  onClose: () => void;
}

const EMPTY_FILTER: ExpressionType = {
  action: 'AND',
  rows: [
    {
      key: 0,
      selected: {
        resource: null,
        resourceGroup: null,
        function: null,
        operator: 'eq',
        value: '',
      },
    },
  ],
};

const INITIAL_ORDER_BY: QueryOrderByClause[] = [fromQueryState.initOrderByClause(0)];

export const QuerySubqueryConfigPanel: FunctionComponent<QuerySubqueryConfigPanelProps> = ({
  org,
  relationshipPath,
  childSObject,
  isOpen,
  onClose,
}) => {
  const [queryFieldsMap, setQueryFieldsMap] = useAtom(fromQueryState.queryFieldsMapState);
  const isTooling = useAtomValue(fromQueryState.isTooling);
  const [subqueryFilters, setSubqueryFilters] = useAtom(fromQueryState.querySubqueryFiltersState);
  const [subqueryOrderBy, setSubqueryOrderBy] = useAtom(fromQueryState.querySubqueryOrderByState);
  const [subqueryLimit, setSubqueryLimit] = useAtom(fromQueryState.querySubqueryLimitState);

  const childBaseKey = useMemo(() => getSubqueryFieldBaseKey(childSObject, relationshipPath), [childSObject, relationshipPath]);

  const [isFetchingBaseFields, setIsFetchingBaseFields] = useState(false);

  // If the user opens the panel on a child relationship they've never expanded in the field picker,
  // queryFieldsMap is empty for this subquery. Lazily populate it using the same fetch path as QueryChildFields.
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    // Retry when the prior fetch left an error entry — otherwise reopening the panel would
    // short-circuit on the non-empty error entry, contradicting the "close and reopen to try
    // again" message shown to the user.
    const existingEntry = queryFieldsMap[childBaseKey];
    if (!isEmpty(existingEntry) && !existingEntry?.hasError) {
      return;
    }
    setIsFetchingBaseFields(true);
    const loadingEntry: QueryFields = {
      key: childBaseKey,
      isPolymorphic: false,
      expanded: true,
      loading: true,
      hasError: false,
      filterTerm: '',
      sobject: childSObject,
      fields: {},
      visibleFields: new Set(),
      selectedFields: new Set(),
    };
    setQueryFieldsMap((prev) => ({ ...prev, [childBaseKey]: loadingEntry }));
    let cancelled = false;
    (async () => {
      try {
        const fetched = await fetchFields(org, loadingEntry, childBaseKey, isTooling);
        if (cancelled) {
          return;
        }
        setQueryFieldsMap((prev) => ({ ...prev, [childBaseKey]: { ...fetched, loading: false } }));
      } catch (ex) {
        logger.warn('[SUBQUERY PANEL] Error fetching base fields', ex);
        if (cancelled) {
          return;
        }
        setQueryFieldsMap((prev) => ({ ...prev, [childBaseKey]: { ...loadingEntry, loading: false, hasError: true } }));
      } finally {
        if (!cancelled) {
          setIsFetchingBaseFields(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      // If the fetch hasn't resolved, drop the loading placeholder so the next
      // mount retries instead of short-circuiting on a stale `{ loading: true }` entry.
      setQueryFieldsMap((prev) => removeInFlightQueryFields(prev, childBaseKey));
    };
    // We intentionally depend only on open + base key; queryFieldsMap is a moving target
    // and isTooling is stable for the life of a panel instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, childBaseKey]);

  const { filterFields, orderByFields } = useMemo(() => {
    const allListItems = Object.values(queryFieldsMap)
      .filter((queryField) => queryField.key === childBaseKey || queryField.key.startsWith(childBaseKey))
      .flatMap((item) => {
        const path = item.key.slice(childBaseKey.length);
        const parentKey = path ? path.slice(0, -1) : ``;
        return getListItemsFromFieldWithRelatedItems(sortQueryFields(item.metadata?.fields || []), parentKey);
      });
    return {
      filterFields: unFlattenedListItemsById(
        groupByFlat(
          allListItems.filter((item) => item.meta?.filterable),
          'id',
        ),
      ),
      orderByFields: unFlattenedListItemsById(
        groupByFlat(
          allListItems.filter((item) => item.meta?.sortable),
          'id',
        ),
      ),
    };
  }, [queryFieldsMap, childBaseKey]);

  const filters = subqueryFilters[relationshipPath] ?? EMPTY_FILTER;
  const orderByClauses = subqueryOrderBy[relationshipPath] ?? INITIAL_ORDER_BY;
  const limit = subqueryLimit[relationshipPath] ?? '';

  const handleFiltersChange = useCallback(
    (next: ExpressionType) => {
      setSubqueryFilters((prev) => ({ ...prev, [relationshipPath]: next }));
    },
    [relationshipPath, setSubqueryFilters],
  );

  const handleOrderByChange = useCallback(
    (next: QueryOrderByClause[]) => {
      setSubqueryOrderBy((prev) => ({ ...prev, [relationshipPath]: next }));
    },
    [relationshipPath, setSubqueryOrderBy],
  );

  const handleLimitChange = useCallback(
    (next: string) => {
      setSubqueryLimit((prev) => ({ ...prev, [relationshipPath]: next }));
    },
    [relationshipPath, setSubqueryLimit],
  );

  const clearSubqueryOptions = useSetAtom(fromQueryState.clearSubqueryOptionsForPath);
  // The filter and order by components only read their value on mount, changing the key shows the cleared state
  const [clearCount, setClearCount] = useState(0);
  const handleClearAll = useCallback(() => {
    clearSubqueryOptions(relationshipPath);
    setClearCount((prev) => prev + 1);
  }, [clearSubqueryOptions, relationshipPath]);

  const summary = useAtomValue(fromQueryState.subqueryOptionsSummaryState)[relationshipPath];
  const hasAnyConfigured = !!summary && (summary.filterCount > 0 || summary.hasOrderBy || !!summary.limit);

  // Describe-on-demand drill-in for related fields in filter/orderBy rows.
  // Also seeds queryFieldsMap so that a later restore of a saved query can resolve
  // filter/orderBy fields that live behind a relationship the user never expanded
  // in the field picker.
  const loadRelatedFields = useCallback(
    async (item: ListItem): Promise<ListItem[]> => {
      try {
        const field = item.meta as Field;
        if (!Array.isArray(field.referenceTo) || field.referenceTo.length <= 0) {
          return [];
        }
        const nestedKey = `${childBaseKey}${item.id}.`;
        const initialEntry: QueryFields = {
          key: nestedKey,
          isPolymorphic: field.referenceTo.length > 1,
          expanded: true,
          loading: false,
          hasError: false,
          filterTerm: '',
          sobject: field.referenceTo[0],
          fields: {},
          visibleFields: new Set(),
          selectedFields: new Set(),
        };
        const fetched = await fetchFields(org, initialEntry, nestedKey, isTooling);
        setQueryFieldsMap((prev) => (prev[nestedKey] ? prev : { ...prev, [nestedKey]: { ...fetched, loading: false } }));
        const sorted = sortQueryFields(fetched.metadata?.fields || []);
        return getListItemsFromFieldWithRelatedItems(sorted, item.id);
      } catch (ex) {
        logger.warn('Error fetching related fields for subquery panel', ex);
        return [];
      }
    },
    [org, isTooling, childBaseKey, setQueryFieldsMap],
  );

  const loadFilterRelatedFields = useCallback(
    async (item: ListItem) => {
      const items = await loadRelatedFields(item);
      return items.filter((child) => child.meta?.filterable);
    },
    [loadRelatedFields],
  );

  const loadOrderByRelatedFields = useCallback(
    async (item: ListItem) => {
      const items = await loadRelatedFields(item);
      return items.filter((child) => child.meta?.sortable);
    },
    [loadRelatedFields],
  );

  const baseFieldsEntry = queryFieldsMap[childBaseKey];
  const hasBaseFieldsError = !!baseFieldsEntry?.hasError;
  const hasChildMetadata = !isEmpty(baseFieldsEntry) && !baseFieldsEntry?.loading && !hasBaseFieldsError;

  return (
    <Panel
      heading={`Subquery Options · ${relationshipPath} (${childSObject})`}
      isOpen={isOpen}
      position="right"
      size="xl"
      fullHeight
      closeOnEscape
      closeOnOutsideClick
      onClosed={onClose}
    >
      <div
        css={css`
          display: flex;
          flex-direction: column;
          height: 100%;
        `}
      >
        <div
          className="slds-p-around_medium slds-is-relative"
          css={css`
            flex: 1 1 auto;
            overflow-y: auto;
          `}
        >
          {isFetchingBaseFields && <Spinner />}
          {hasBaseFieldsError && !isFetchingBaseFields && (
            <p className="slds-text-body_small slds-text-color_error slds-m-bottom_medium">
              There was an error loading fields for this object. Close and reopen the panel to try again.
            </p>
          )}
          {!hasChildMetadata && !hasBaseFieldsError && !isFetchingBaseFields && (
            <p className="slds-text-body_small slds-text-color_weak slds-m-bottom_medium">Loading fields…</p>
          )}
          {hasChildMetadata && (
            <Fragment>
              <section className="slds-m-bottom_medium">
                <h3 className="slds-text-heading_small slds-m-bottom_x-small">Filters</h3>
                <QueryFilter
                  key={`filter-${clearCount}`}
                  org={org}
                  sobject={childSObject}
                  fields={filterFields}
                  filtersOrHaving={filters}
                  setFiltersOrHaving={handleFiltersChange}
                  onLoadRelatedFields={loadFilterRelatedFields}
                />
              </section>

              <section className="slds-m-bottom_medium">
                <h3 className="slds-text-heading_small slds-m-bottom_x-small">Order By</h3>
                <QueryOrderBy
                  key={`order-by-${clearCount}`}
                  sobject={childSObject}
                  fields={orderByFields}
                  orderByClauses={orderByClauses}
                  setOrderByClauses={handleOrderByChange}
                  onLoadRelatedFields={loadOrderByRelatedFields}
                />
              </section>

              <section>
                <h3 className="slds-text-heading_small slds-m-bottom_x-small">Limit</h3>
                <QueryLimit idPrefix={`subquery-limit-${relationshipPath}`} limit={limit} setLimit={handleLimitChange} />
              </section>
            </Fragment>
          )}
        </div>
        <div
          className="slds-p-around_small slds-border_top"
          css={css`
            flex: 0 0 auto;
            display: flex;
            justify-content: space-between;
            align-items: center;
          `}
        >
          {/* Stays focusable while its own click disables it — native disabled would drop focus to <body> */}
          <button
            className="slds-button slds-button"
            type="button"
            title="Remove all filter, order by, and limit settings for this subquery"
            {...ariaDisabledButtonProps(!hasAnyConfigured, () => handleClearAll())}
          >
            Clear
          </button>
          <button className="slds-button slds-button_neutral" type="button" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </Panel>
  );
};

export default QuerySubqueryConfigPanel;
