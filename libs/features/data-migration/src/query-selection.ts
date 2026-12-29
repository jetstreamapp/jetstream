import type { ScopeNode } from '@jetstream/data-migration-engine';
import { getScopeNodeId, getUnsupportedReason, looksLikeId, to18 } from '@jetstream/data-migration-engine';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { DescribeSObjectResult } from '@jetstream/types';
import type { DataMigrationHandoff } from '@jetstream/ui-core';
import { Compose, isFieldSubquery, type FieldType, type Subquery } from '@jetstreamapp/soql-parser-js';
import { getNewRootId } from './migration-scope-utils';

/** What step 1 is opened with from Query Results */
export interface QuerySelection {
  sourceOrgUniqueId: string;
  sobject: string;
  recordCount: number;
  /** One starting object with exactly these records, or none when they cannot be migrated */
  roots: ScopeNode[];
  /** Subqueries that are not part of the selection, each with the reason */
  notCarriedOver: { name: string; reason: string }[];
  /** The query showed deleted records, which are not read */
  includesDeleted: boolean;
}

type DescribeObject = (sobject: string) => Promise<DescribeSObjectResult>;

/** Whether a name is used as a prefix, such as `c.` in `c.Name`. Text between quotes is not looked at. */
function hasPrefix(soql: string, prefix: string) {
  const withoutText = soql.replace(/'(?:\\.|[^'\\])*'/g, "''");
  return new RegExp(`(^|[^\\w.])${prefix}\\.`, 'i').test(withoutText);
}

/** The filter, order and limit of a subquery, or why the engine cannot read exactly the same records */
function getSubqueryRecords(subquery: Subquery): { where?: string; orderBy?: string; limitPerParent?: number } | { reason: string } {
  const { where, orderBy, limit, offset, usingScope, withDataCategory, groupBy, having, sObjectAlias, relationshipName } = subquery;
  if (offset) {
    return { reason: 'OFFSET is not supported' };
  }
  if (usingScope) {
    return { reason: 'USING SCOPE is not supported' };
  }
  if (withDataCategory) {
    return { reason: 'WITH DATA CATEGORY is not supported' };
  }
  if (groupBy || having) {
    return { reason: 'grouping is not supported' };
  }
  // The engine has no limit of 0, and leaving it out would read every record
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
    return { reason: `LIMIT ${limit} selects no records` };
  }
  const compose = new Compose({}, { autoCompose: false });
  const whereText = where ? compose.parseWhereOrHavingClause(where).trim() : '';
  const orderByText = orderBy ? compose.parseOrderBy(orderBy).trim() : '';
  // The engine queries the child object itself, where these names mean nothing
  const prefix = [sObjectAlias, relationshipName].find((name) => name && (hasPrefix(whereText, name) || hasPrefix(orderByText, name)));
  if (prefix) {
    return { reason: `its filter or sort order uses the prefix "${prefix}."` };
  }
  return {
    ...(whereText ? { where: whereText } : {}),
    ...(orderByText ? { orderBy: orderByText } : {}),
    ...(limit ? { limitPerParent: limit } : {}),
  };
}

const getSubqueries = (fields: FieldType[] | undefined) => (fields ?? []).filter(isFieldSubquery).map(({ subquery }) => subquery);

/**
 * The selection of step 1 for records selected in Query Results. A subquery that cannot be read with exactly its own
 * filter, order and limit is left out and listed, so nothing more than the query asked for is ever read.
 */
export async function getQuerySelection(
  { orgUniqueId, sobject, recordIds, parsedQuery, includesDeleted }: DataMigrationHandoff,
  describe: DescribeObject,
): Promise<QuerySelection> {
  const notCarriedOver: QuerySelection['notCarriedOver'] = [];
  const ids = Array.from(new Set(recordIds.map(to18)));
  const selection = { sourceOrgUniqueId: orgUniqueId, sobject, recordCount: ids.length, notCarriedOver, includesDeleted };

  const rootReason = getUnsupportedReason(sobject);
  if (rootReason) {
    notCarriedOver.push({ name: sobject, reason: rootReason });
    return { ...selection, roots: [] };
  }
  // A starting object without Ids reads every record of the object
  if (!ids.length || !ids.every(looksLikeId)) {
    notCarriedOver.push({ name: sobject, reason: 'the selected rows have no record Ids' });
    return { ...selection, roots: [] };
  }

  /** Lists a subquery and everything nested in it */
  function leaveOut(subquery: Subquery, path: string, reason: string) {
    notCarriedOver.push({ name: path, reason });
    getSubqueries(subquery.fields).forEach((nested) =>
      leaveOut(nested, `${path}.${nested.relationshipName}`, `${subquery.relationshipName} is not included`),
    );
  }

  async function getChild(parent: ScopeNode, subquery: Subquery): Promise<ScopeNode | { reason: string }> {
    const relationshipName = subquery.relationshipName.toLowerCase();
    const relationships = (await describe(parent.sobject)).childRelationships.filter(
      (relationship) => relationship.relationshipName?.toLowerCase() === relationshipName,
    );
    if (relationships.length !== 1 || !relationships[0].field) {
      return { reason: `${parent.sobject} has no single relationship with this name` };
    }
    const [{ childSObject, field }] = relationships;
    const unsupportedReason = getUnsupportedReason(childSObject);
    if (unsupportedReason) {
      return { reason: unsupportedReason };
    }
    const childDescribe = await describe(childSObject);
    const lookup = childDescribe.fields.find(({ name }) => name.toLowerCase() === field.toLowerCase());
    if (!childDescribe.queryable || !lookup) {
      return { reason: `${childSObject} records cannot be read by ${field}` };
    }
    // A lookup to several objects (Task.WhatId) is fine as well: children are read by the exact Ids of their parents
    const records = getSubqueryRecords(subquery);
    if ('reason' in records) {
      return records;
    }
    return {
      id: getScopeNodeId(parent.id, 'child', childSObject, field),
      sobject: childSObject,
      via: { kind: 'child', field, ...records },
      children: [],
    };
  }

  async function addChildren(parent: ScopeNode, fields: FieldType[] | undefined, parentPath: string) {
    for (const subquery of getSubqueries(fields)) {
      const path = `${parentPath}${subquery.relationshipName}`;
      let child: ScopeNode | { reason: string };
      try {
        child = await getChild(parent, subquery);
      } catch (ex) {
        child = { reason: `the relationship could not be checked. ${getErrorMessage(ex)}` };
      }
      if ('reason' in child) {
        leaveOut(subquery, path, child.reason);
        continue;
      }
      const { id } = child;
      if (parent.children.some((other) => other.id === id)) {
        leaveOut(subquery, path, 'the same relationship is already included');
        continue;
      }
      parent.children.push(child);
      await addChildren(child, subquery.fields, `${path}.`);
    }
  }

  const root: ScopeNode = { id: getNewRootId([]), sobject, via: { kind: 'root', ids }, children: [] };
  if (parsedQuery) {
    await addChildren(root, parsedQuery.fields, '');
  } else {
    notCarriedOver.push({ name: 'Subqueries', reason: 'the query could not be read' });
  }
  return { ...selection, roots: [root] };
}
