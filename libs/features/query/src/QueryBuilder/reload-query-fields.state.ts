import { logger } from '@jetstream/shared/client-logger';
import { describeSObject, getDescribeCacheVersion } from '@jetstream/shared/data';
import { fetchFields, getListItemsFromFieldWithRelatedItems, reloadListItems, sortQueryFields } from '@jetstream/shared/ui-utils';
import { getSubqueryParentPath, getSubqueryRelationshipName, isSubqueryPathBelow } from '@jetstream/shared/utils';
import { ChildRelationship, Field, ListItem, QueryFields, SalesforceOrgUi } from '@jetstream/types';
import { fromQueryState } from '@jetstream/ui-core';
import {
  BASE_FIELD_SEPARATOR,
  getQueryFieldBaseKey,
  getSubqueryPathFromFieldKey,
  getVisibleQueryFields,
  isGroupableField,
} from '@jetstream/ui-core/shared';
import { atom } from 'jotai';
import isEqual from 'lodash/isEqual';

export interface ReloadQueryFieldsOptions {
  org: SalesforceOrgUi;
  sobject: string;
  isTooling: boolean;
  isAbandoned: () => boolean;
}

/** Keep the prior reference if nothing changed, the related objects start over at the first level when it is replaced */
function getChildRelationships(prior: ChildRelationship[] | undefined, reloaded: ChildRelationship[] | undefined) {
  return isEqual(prior, reloaded) ? prior : reloaded;
}

function getRelationshipKeys(fieldsMap: Record<string, QueryFields>): Set<string> {
  return new Set(
    Object.values(fieldsMap).flatMap(({ fields }) => Object.values(fields).flatMap(({ relationshipKey }) => relationshipKey ?? [])),
  );
}

/**
 * Subqueries whose relationship no longer exists on the parent object, or now belongs to a different child object.
 * Only parents that were reloaded are considered. Anything nested within a removed subquery is not listed separately.
 */
function getRemovedSubqueryPaths(fieldsMap: Record<string, QueryFields>, isReloaded: (queryFields: QueryFields) => boolean): string[] {
  // The base object has an empty path. Expanded lookups share the path of their subquery, so they are skipped
  const objectsByPath = new Map(
    Object.values(fieldsMap)
      .filter(({ key }) => key.endsWith(BASE_FIELD_SEPARATOR))
      .map((queryFields) => [getSubqueryPathFromFieldKey(queryFields.key) ?? '', queryFields]),
  );
  return Array.from(objectsByPath)
    .filter(([relationshipPath, { sobject }]) => {
      const parent = objectsByPath.get(getSubqueryParentPath(relationshipPath));
      if (!relationshipPath || !parent || !isReloaded(parent)) {
        return false;
      }
      return !parent.childRelationships?.some(
        ({ relationshipName, childSObject }) =>
          relationshipName === getSubqueryRelationshipName(relationshipPath) && childSObject === sobject,
      );
    })
    .map(([relationshipPath]) => relationshipPath);
}

/**
 * Replace the fields of every loaded object with the reloaded ones, but keep what the user did with them:
 * selected fields, search terms and expanded relationships. Only what no longer exists is dropped.
 *
 * Objects missing from `reloadedFields` are kept as they are. So is a lookup that was switched to another object in the
 * meantime (`Owner` from user to group), its key is the same for every object that it can point to.
 */
export function mergeReloadedQueryFields(
  fieldsMap: Record<string, QueryFields>,
  reloadedFields: Record<string, QueryFields>,
): { fieldsMap: Record<string, QueryFields>; removedSelectedFields: Set<string>; removedSubqueryPaths: string[] } {
  const getReloaded = ({ key, sobject }: QueryFields) => (reloadedFields[key]?.sobject === sobject ? reloadedFields[key] : undefined);

  const mergedFieldsMap: Record<string, QueryFields> = {};
  Object.entries(fieldsMap).forEach(([key, prior]) => {
    const reloaded = getReloaded(prior);
    mergedFieldsMap[key] = reloaded
      ? {
          ...prior,
          fields: reloaded.fields,
          metadata: reloaded.metadata,
          childRelationships: getChildRelationships(prior.childRelationships, reloaded.childRelationships),
          selectedFields: new Set(Array.from(prior.selectedFields).filter((field) => reloaded.fields[field])),
          loading: false,
          hasError: false,
        }
      : prior;
  });

  // Objects that were reached through a lookup that no longer exists, along with everything expanded below them
  const relationshipKeys = getRelationshipKeys(mergedFieldsMap);
  const removedRelationshipKeys = Array.from(getRelationshipKeys(fieldsMap)).filter((key) => !relationshipKeys.has(key));
  Object.keys(mergedFieldsMap)
    .filter((key) => removedRelationshipKeys.some((removedKey) => key.startsWith(removedKey)))
    .forEach((key) => delete mergedFieldsMap[key]);

  const removedSubqueryPaths = getRemovedSubqueryPaths(mergedFieldsMap, (queryFields) => !!getReloaded(queryFields));
  Object.keys(mergedFieldsMap)
    .filter((key) => {
      const relationshipPath = getSubqueryPathFromFieldKey(key);
      return (
        relationshipPath !== null &&
        removedSubqueryPaths.some((removedPath) => relationshipPath === removedPath || isSubqueryPathBelow(relationshipPath, removedPath))
      );
    })
    .forEach((key) => delete mergedFieldsMap[key]);

  Object.values(mergedFieldsMap).forEach((queryFields) => {
    if (getReloaded(queryFields)) {
      queryFields.visibleFields = getVisibleQueryFields(mergedFieldsMap, queryFields.fields, queryFields.filterTerm);
    }
  });

  const removedSelectedFields = new Set(
    Object.entries(fieldsMap).flatMap(([key, { selectedFields }]) =>
      Array.from(selectedFields)
        .filter((field) => !mergedFieldsMap[key]?.selectedFields.has(field))
        .map((field) => `${key}${field}`),
    ),
  );

  return { fieldsMap: mergedFieldsMap, removedSelectedFields, removedSubqueryPaths };
}

function getRelatedSobjects(listItems: ListItem[]): string[] {
  return listItems.flatMap(({ childItems, meta }) =>
    childItems?.length ? [...((meta as Field | undefined)?.referenceTo?.slice(0, 1) ?? []), ...getRelatedSobjects(childItems)] : [],
  );
}

/** Every object that has its fields shown in the query builder, including lookups that are only expanded in a filter or order by */
export const loadedSobjectsState = atom((get): string[] => {
  const sobjects = Object.values(get(fromQueryState.queryFieldsMapState)).flatMap(({ sobject, loading }) => (loading ? [] : sobject));
  const relatedSobjects = [
    fromQueryState.filterQueryFieldsState,
    fromQueryState.orderByQueryFieldsState,
    fromQueryState.groupByQueryFieldsState,
  ].flatMap((listItemsState) => getRelatedSobjects(get(listItemsState)));
  return Array.from(new Set([...sobjects, ...relatedSobjects]));
});

/**
 * Describe every object that is loaded in the query builder again.
 * The current fields stay available while this is in progress, and are kept if an object could not be described.
 *
 * @returns false if some of the objects could not be described
 */
export const reloadQueryFieldsState = atom(
  null,
  async (get, set, { org, sobject, isTooling, isAbandoned }: ReloadQueryFieldsOptions): Promise<boolean> => {
    const describeCacheVersion = getDescribeCacheVersion(org);
    const baseKey = getQueryFieldBaseKey(sobject);
    const loadedFields = Object.values(get(fromQueryState.queryFieldsMapState)).filter(({ loading }) => !loading);

    const results = await Promise.all(
      loadedFields.map(async (queryFields) => {
        try {
          return await fetchFields(org, queryFields, queryFields.key, isTooling);
        } catch (ex) {
          logger.warn('Error reloading query fields', ex);
          return null;
        }
      }),
    );
    if (isAbandoned()) {
      return true;
    }
    const reloadedFields = Object.fromEntries(results.flatMap((queryFields) => (queryFields ? [[queryFields.key, queryFields]] : [])));

    const baseFields = reloadedFields[baseKey];
    const reloadFieldListItems = (listItems: ListItem[], isUsable: (field: Field) => boolean) =>
      reloadListItems(
        listItems,
        getListItemsFromFieldWithRelatedItems(sortQueryFields((baseFields?.metadata?.fields ?? []).filter(isUsable))),
        async (item) => {
          const { data } = await describeSObject(org, (item.meta as Field).referenceTo?.[0] || '', isTooling);
          return getListItemsFromFieldWithRelatedItems(sortQueryFields(data.fields), item.id).filter(({ meta }) => isUsable(meta));
        },
      );

    if (baseFields) {
      const [filterFields, orderByFields, groupByFields] = await Promise.all([
        reloadFieldListItems(get(fromQueryState.filterQueryFieldsState), (field) => field.filterable),
        reloadFieldListItems(get(fromQueryState.orderByQueryFieldsState), (field) => field.sortable),
        reloadFieldListItems(get(fromQueryState.groupByQueryFieldsState), isGroupableField),
      ]);
      if (isAbandoned()) {
        return true;
      }
      set(fromQueryState.filterQueryFieldsState, filterFields);
      set(fromQueryState.orderByQueryFieldsState, orderByFields);
      set(fromQueryState.groupByQueryFieldsState, groupByFields);
      set(fromQueryState.queryChildRelationships, (prior) => getChildRelationships(prior, baseFields.childRelationships) ?? []);
    }

    const { fieldsMap, removedSelectedFields, removedSubqueryPaths } = mergeReloadedQueryFields(
      get(fromQueryState.queryFieldsMapState),
      reloadedFields,
    );
    set(fromQueryState.queryFieldsMapState, fieldsMap);

    if (removedSelectedFields.size) {
      set(fromQueryState.selectedQueryFieldsState, (prior) =>
        prior.filter(({ field }) => !removedSelectedFields.has(`${baseKey}${field}`)),
      );
      const removedSubqueryFields = new Set(
        Array.from(removedSelectedFields)
          .filter((key) => getSubqueryPathFromFieldKey(key) !== null)
          .map((key) => `${getSubqueryPathFromFieldKey(key)}|${key.slice(key.indexOf('|') + 1)}`),
      );
      set(fromQueryState.selectedSubqueryFieldsState, (prior) =>
        Object.fromEntries(
          Object.entries(prior).map(([relationshipPath, fields]) => [
            relationshipPath,
            fields.filter(({ field }) => !removedSubqueryFields.has(`${relationshipPath}|${field}`)),
          ]),
        ),
      );
    }

    if (removedSubqueryPaths.length) {
      set(fromQueryState.removeSubqueries, removedSubqueryPaths);
    }

    // An object that is no longer reachable does not matter, it was likely deleted
    const isComplete = loadedFields.every(({ key }) => reloadedFields[key] || !fieldsMap[key]);
    if (isComplete) {
      set(fromQueryState.queryFieldsDescribeVersion, describeCacheVersion);
    }
    return isComplete;
  },
);
