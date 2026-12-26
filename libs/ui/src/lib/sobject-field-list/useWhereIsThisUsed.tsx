import { logger } from '@jetstream/shared/client-logger';
import { queryWithCache } from '@jetstream/shared/data';
import { useReducerFetchFn } from '@jetstream/shared/ui-utils';
import { getErrorMessage, parseCustomFieldApiNameForTooling } from '@jetstream/shared/utils';
import { ListItem, SalesforceOrgUi } from '@jetstream/types';
import orderBy from 'lodash/orderBy';
import { useCallback, useEffect, useReducer, useRef } from 'react';

export interface MetadataDependencyEntityDefinition {
  Id: string;
  DeveloperName: string;
  EntityDefinitionId: string;
  TableEnumOrId: string;
}

export interface MetadataDependency {
  MetadataComponentId: string;
  MetadataComponentName: string;
  MetadataComponentNamespace: string;
  MetadataComponentType: string;
}

/** Expects the full field API name including the `__c` suffix; non-custom names produce a query with no results. */
export function getEntityDefinitionQuery(sobject: string, fieldApiName: string) {
  const parsed = parseCustomFieldApiNameForTooling(fieldApiName);
  if (!parsed) {
    return `SELECT Id, DeveloperName, EntityDefinitionId, TableEnumOrId FROM CustomField WHERE Id = NULL LIMIT 1`;
  }
  const nsClause =
    parsed.namespacePrefix != null && parsed.namespacePrefix.length > 0
      ? ` AND NamespacePrefix = '${parsed.namespacePrefix}'`
      : ' AND NamespacePrefix = null';
  return `SELECT Id, DeveloperName, EntityDefinitionId, TableEnumOrId
  FROM CustomField
  WHERE EntityDefinition.QualifiedApiName = '${sobject}'
  AND DeveloperName = '${parsed.developerName}'${nsClause}
  LIMIT 1`;
}

function getDependencyQuery(RefMetadataComponentId: string) {
  return `SELECT MetadataComponentId, MetadataComponentName, MetadataComponentNamespace, MetadataComponentType
  FROM MetadataComponentDependency
  WHERE RefMetadataComponentId = '${RefMetadataComponentId}'
  ORDER BY MetadataComponentType`;
}

export function useWhereIsThisUsed(org: SalesforceOrgUi, sobject: string, fieldApiName: string) {
  const isMounted = useRef(true);

  const [{ hasLoaded, loading, data, hasError, errorMessage }, dispatch] = useReducer(
    useReducerFetchFn<ListItem<string, MetadataDependency>[]>(),
    {
      hasLoaded: false,
      loading: false,
      hasError: false,
      data: [],
    },
  );

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const load = useCallback(
    async (skipRequestCache = false) => {
      try {
        dispatch({ type: 'REQUEST', payload: [] });
        const entityDefinition = (
          await queryWithCache<MetadataDependencyEntityDefinition>(
            org,
            getEntityDefinitionQuery(sobject, fieldApiName),
            true,
            skipRequestCache,
          )
        ).data.queryResults.records[0];
        if (!entityDefinition) {
          if (isMounted.current) {
            dispatch({ type: 'SUCCESS', payload: [] });
          }
          return;
        }
        const dependencies = (
          await queryWithCache<MetadataDependency>(org, getDependencyQuery(entityDefinition.Id), true, skipRequestCache)
        ).data.queryResults.records;

        if (isMounted.current) {
          dispatch({ type: 'SUCCESS', payload: getListItemFromQueryResults(dependencies) });
        }
      } catch (ex) {
        logger.warn('[useWhereIsThisUsed][ERROR]', getErrorMessage(ex));
        if (isMounted.current) {
          dispatch({ type: 'ERROR', payload: { errorMessage: getErrorMessage(ex) } });
        }
      }
    },
    [org, sobject, fieldApiName],
  );

  return { loadDependencies: load, loading, items: data, hasLoaded, hasError, errorMessage };
}

/**
 * Convert records into ListItem
 * @param records
 */
function getListItemFromQueryResults(records: MetadataDependency[]) {
  return orderBy(records, ['MetadataComponentType', 'MetadataComponentName']).map((record): ListItem<string, MetadataDependency> => {
    let label = record.MetadataComponentName;
    if (record.MetadataComponentNamespace) {
      label += ` (${record.MetadataComponentNamespace})`;
    }
    return {
      id: record.MetadataComponentId,
      label,
      secondaryLabel: record.MetadataComponentType,
      value: record.MetadataComponentId,
      meta: record,
      title: label,
    };
  });
}
