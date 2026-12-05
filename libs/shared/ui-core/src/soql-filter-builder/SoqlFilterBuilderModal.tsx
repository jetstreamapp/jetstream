import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { convertFiltersToWhereClause } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { ExpressionType, Field, ListItem, QueryFilterOperator, SalesforceOrgUi } from '@jetstream/types';
import { ExpressionContainer, Grid, Modal, ScopedNotification, Spinner, useFieldListItemsWithDrillIn } from '@jetstream/ui';
import { QUERY_OPERATORS, getResourceTypeFnsFromFields } from '@jetstream/ui-core/shared';
import { composeQuery, parseQuery, type WhereClause } from '@jetstreamapp/soql-parser-js';
import { useEffect, useMemo, useState } from 'react';
import { normalizeWhereClause } from '../mass-update-records/mass-update-records.utils';
import { restoreQuery } from '../query/RestoreQuery/query-restore-utils';

const DISABLE_VALUE_FOR_OPERATORS: QueryFilterOperator[] = ['isNull', 'isNotNull'];

export interface SoqlFilterBuilderModalProps {
  org: SalesforceOrgUi;
  sobject: string;
  /** The condition to open with, without the WHERE keyword. Shown in the builder when it can be read back. */
  initialWhereClause?: string | null;
  header?: string;
  onApply: (whereClause: string) => void;
  onClose: () => void;
}

/** Leaves out the fields Salesforce refuses in a WHERE clause (long text, rich text, encrypted), at every level */
function keepFilterableFields(items: ListItem[]): ListItem[] {
  return items
    .filter(({ meta }) => (meta as Partial<Field> | undefined)?.filterable !== false)
    .map((item) => (item.childItems ? { ...item, childItems: keepFilterableFields(item.childItems) } : item));
}

/** Turns the conditions chosen in the builder into the text after WHERE, on one line */
export function composeWhereClauseText(sobject: string, filters: ExpressionType | null): string {
  const where = filters ? convertFiltersToWhereClause<WhereClause>(filters) : undefined;
  if (!where) {
    return '';
  }
  const soql = composeQuery({ sObject: sobject, fields: [{ type: 'Field', field: 'Id' }], where }, { format: false });
  const whereIndex = soql.toUpperCase().indexOf(' WHERE ');
  return whereIndex < 0 ? '' : soql.slice(whereIndex + ' WHERE '.length).trim();
}

/**
 * The query page's filter builder in a modal, for anywhere a SOQL condition is otherwise typed by hand. The user
 * builds the conditions visually and gets back the text of the condition.
 */
export const SoqlFilterBuilderModal = ({
  org,
  sobject,
  initialWhereClause,
  header = 'Build a filter',
  onApply,
  onClose,
}: SoqlFilterBuilderModalProps) => {
  const { fields, setFields, loadFields, loadChildFields } = useFieldListItemsWithDrillIn(org);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** Set when the existing text could not be shown in the builder, so the user knows applying replaces it */
  const [couldNotRestore, setCouldNotRestore] = useState(false);
  /** Set when only some of the existing conditions could be shown, so the user knows the rest are left out */
  const [partlyRestored, setPartlyRestored] = useState(false);
  const [initialFilters, setInitialFilters] = useState<ExpressionType | undefined>(undefined);
  const [filters, setFilters] = useState<ExpressionType | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await loadFields(sobject);
      // A condition typed or pasted by hand may still have its WHERE keyword
      const existing = normalizeWhereClause(initialWhereClause ?? '').trim();
      if (existing) {
        try {
          const restored = await restoreQuery(org, parseQuery(`SELECT Id FROM ${sobject} WHERE ${existing}`));
          if (!cancelled) {
            // The restored list also holds the related fields the conditions use, already expanded
            setFields(restored.filterQueryFieldsState);
            setInitialFilters(restored.queryFiltersState);
            setFilters(restored.queryFiltersState);
            setPartlyRestored(!!restored.missingMisc?.length || !!restored.missingFields?.length);
          }
        } catch (ex) {
          logger.warn('[FILTER BUILDER] Could not show the existing filter in the builder', ex);
          if (!cancelled) {
            setCouldNotRestore(true);
          }
        }
      }
    })()
      .catch((ex) => !cancelled && setError(getErrorMessage(ex)))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
    // The builder is opened for one object and one starting filter
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const filterableFields = useMemo(() => keepFilterableFields(fields), [fields]);
  const getResourceTypeFns = useMemo(() => getResourceTypeFnsFromFields(filterableFields), [filterableFields]);
  const whereClause = useMemo(() => composeWhereClauseText(sobject, filters), [sobject, filters]);

  return (
    <Modal
      header={header}
      tagline={sobject}
      size="lg"
      closeOnBackdropClick={false}
      onClose={onClose}
      footer={
        <>
          <button className="slds-button slds-button_neutral" onClick={onClose}>
            Close
          </button>
          <button
            className="slds-button slds-button_brand"
            disabled={loading || !!error || !whereClause}
            onClick={() => {
              onApply(whereClause);
              onClose();
            }}
          >
            Use this filter
          </button>
        </>
      }
    >
      <div
        className="slds-is-relative"
        css={css`
          min-height: 50vh;
        `}
      >
        {loading && <Spinner />}
        {error && <ScopedNotification theme="error">{error}</ScopedNotification>}
        {couldNotRestore && (
          <ScopedNotification theme="warning" className="slds-m-bottom_x-small">
            The current filter cannot be shown in the builder. Building a new one here replaces it.
          </ScopedNotification>
        )}
        {partlyRestored && (
          <ScopedNotification theme="warning" className="slds-m-bottom_x-small">
            Part of the current filter cannot be shown in the builder and is left out here. Using the filter built here replaces the current
            one.
          </ScopedNotification>
        )}
        {!loading && !error && (
          <>
            <ExpressionContainer
              org={org}
              expressionInitValue={initialFilters}
              actionLabel="Filter When"
              operatorHelpText="Use the In or Not In operators to match against a list of values."
              resourceLabel="Field"
              resources={filterableFields}
              resourceListHeader={sobject}
              resourceDrillInOnLoad={loadChildFields}
              operators={QUERY_OPERATORS}
              getResourceTypeFns={getResourceTypeFns}
              disableValueForOperators={DISABLE_VALUE_FOR_OPERATORS}
              onChange={setFilters}
            />
            {whereClause && (
              <Grid vertical className="slds-m-top_medium">
                <span className="slds-form-element__label">Filter</span>
                <code className="slds-text-font_monospace slds-box slds-box_x-small" data-testid="filter-builder-preview">
                  {whereClause}
                </code>
              </Grid>
            )}
          </>
        )}
      </div>
    </Modal>
  );
};
