import type { ScopeNode, ScopeNodeCount, ScopeTotal } from '@jetstream/data-migration-engine';
import { flattenScope } from '@jetstream/data-migration-engine';
import type { DescribeSObjectResult } from '@jetstream/types';
import { isValidWhereClause } from '@jetstream/ui-core';

const ROOT_ID = 'root';

export type RootVia = Extract<ScopeNode['via'], { kind: 'root' }>;

export function updateNode(node: ScopeNode, nodeId: string, change: (node: ScopeNode) => ScopeNode): ScopeNode {
  if (node.id === nodeId) {
    return change(node);
  }
  return { ...node, children: node.children.map((child) => updateNode(child, nodeId, change)) };
}

export function removeNode(node: ScopeNode, nodeId: string): ScopeNode {
  return { ...node, children: node.children.filter((child) => child.id !== nodeId).map((child) => removeNode(child, nodeId)) };
}

export function getNewRootId(roots: ScopeNode[]) {
  const used = new Set(roots.map(({ id }) => id));
  let id = ROOT_ID;
  for (let i = 2; used.has(id); i++) {
    id = `${ROOT_ID}-${i}`;
  }
  return id;
}

/** Whatever was typed is kept in the draft, valid or not, so a wrong limit is never read as "no limit" */
export function isValidLimit(limit: number | undefined) {
  return limit === undefined || (Number.isInteger(limit) && limit > 0);
}

/** The first thing that keeps the selected records from being read, or null */
export function getScopeProblem(roots: ScopeNode[]): string | null {
  if (!roots.length) {
    return 'Select an object';
  }
  for (const {
    node: { sobject, via },
  } of flattenScope(roots)) {
    if (via.kind === 'parent') {
      continue;
    }
    // An empty list of Ids would read every record of the object, so it counts as not filled in
    if (via.kind === 'root' && via.ids) {
      if (!via.ids.length) {
        return `Enter the record Ids for ${sobject}`;
      }
      continue;
    }
    if (via.where && !isValidWhereClause(via.where)) {
      return `Fix the filter for ${sobject}`;
    }
    if (!isValidLimit(via.kind === 'root' ? via.limit : via.limitPerParent)) {
      return `Fix the record limit for ${sobject}`;
    }
  }
  return null;
}

/** Record Ids belong to the org they were copied from */
export function clearRecordIds(roots: ScopeNode[]): ScopeNode[] {
  return roots.map((root) => (root.via.kind === 'root' && root.via.ids ? { ...root, via: { ...root.via, ids: [] } } : root));
}

export function hasRecordIds(roots: ScopeNode[]) {
  return roots.some(({ via }) => via.kind === 'root' && !!via.ids?.length);
}

export function getDefaultName(roots: ScopeNode[], targetLabel: string) {
  return `${roots.map(({ sobject }) => sobject).join(', ')} to ${targetLabel}`;
}

function pluralize(count: number, noun: string) {
  return `${count.toLocaleString()} ${count === 1 ? noun : `${noun}s`}`;
}

/** The records one object of the selection brings in */
export function describeNodeCount(nodeCount: ScopeNodeCount): string {
  if (nodeCount.status === 'counted') {
    return `${nodeCount.certain ? '' : 'About '}${pluralize(nodeCount.count, 'record')}`;
  }
  return nodeCount.upTo === undefined ? 'Counted when read' : `Up to ${pluralize(nodeCount.upTo, 'record')}`;
}

/** Referenced objects that are brought along are only found while reading, so they are never part of the count */
export function describeScopeTotal({ minimum, maximum, certain, uncounted }: ScopeTotal, broughtAlong: string[]): string {
  if (maximum === null || broughtAlong.length) {
    const notCounted = `${pluralize(new Set([...uncounted, ...broughtAlong]).size, 'object')} not counted yet`;
    return minimum ? `${certain ? 'At least' : 'About'} ${pluralize(minimum, 'record')}, ${notCounted}` : notCounted;
  }
  // The read may pick other records, so neither end of the range is a bound
  if (!certain) {
    return `About ${pluralize(maximum, 'record')}`;
  }
  return `${maximum > minimum ? 'Up to ' : ''}${pluralize(maximum, 'record')}`;
}

/**
 * `over` only when the read is certain to stop at the limit. `maybe` when records may have been counted twice, or when
 * it depends on which records a limit picks. `unsure` when the count is within the limit but does not cover everything
 * the read could find.
 */
export function getLimitStatus(
  total: ScopeTotal | null,
  maxRecords: number,
  broughtAlong: string[] = [],
): 'within' | 'unsure' | 'maybe' | 'over' {
  if (!total) {
    return 'within';
  }
  if (total.certainMinimum > maxRecords) {
    return 'over';
  }
  if ((total.maximum ?? total.minimum) > maxRecords) {
    return 'maybe';
  }
  const isComplete = total.certain && total.maximum !== null;
  const canReachLimit = !isComplete && (total.ceiling === null || total.ceiling > maxRecords);
  return canReachLimit || broughtAlong.length ? 'unsure' : 'within';
}

/** The field and direction of an order with one field. Null for any other order. */
export function parseOrderBy(orderBy: string | undefined): { field: string; descending: boolean } | null {
  const [, field, direction] = /^\s*(\w+)(?:\s+(ASC|DESC))?(?:\s+NULLS\s+(?:FIRST|LAST))?\s*$/i.exec(orderBy ?? '') ?? [];
  return field ? { field, descending: direction?.toUpperCase() === 'DESC' } : null;
}

/** Salesforce puts records without a value first unless it is told otherwise, and those are rarely the ones that are meant */
export function buildOrderBy({ name, nillable }: { name: string; nillable: boolean }, descending: boolean) {
  return `${name} ${descending ? 'DESC' : 'ASC'}${nillable ? ' NULLS LAST' : ''}`;
}

/** The order a limit starts with: the newest records. An order that is there already is kept. */
export function getOrderForNewLimit(describe: DescribeSObjectResult | undefined, orderBy: string | undefined) {
  const canSortByCreated = !!describe?.fields.some(({ name, sortable }) => name === 'CreatedDate' && sortable);
  return orderBy ?? (canSortByCreated ? 'CreatedDate DESC' : undefined);
}
