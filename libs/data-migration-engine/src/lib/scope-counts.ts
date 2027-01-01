import { fetchByIds, getLimitedRelationshipName, getParentsPerLimitedQuery, isFilterDefinedRoot, readLimitedChildIds } from './extract';
import { getSourceFilter } from './handlers';
import { assertRecordIds } from './recipe';
import type { RelatedOption } from './scope';
import { getScopeNodeId } from './scope';
import { chunkValues, cleanWhere, getKeyPrefix, getLimitOrder, looksLikeId, quoteIds, to18 } from './soql';
import type { OrgClient, ScopeNode, SfRecord } from './types';

/** What counting one node may cost. Anything that needs more is left to be counted while the records are read. */
const MAX_NODE_REQUESTS = 25;
const IDS_PER_REQUEST = 200;
const MAX_WALKED_IDS = MAX_NODE_REQUESTS * IDS_PER_REQUEST;
const MAX_CONCURRENT_REQUESTS = 3;
/** What counting a whole selection may cost. The nodes nearest to a root come first. */
const MAX_SCOPE_REQUESTS = 100;

export type ScopeNodeCount =
  | {
      status: 'counted';
      count: number;
      /**
       * False when the node hangs off records picked by a limit. Salesforce does not promise to pick the same ones
       * again, so the read may find a different number.
       */
      certain: boolean;
      /** Pasted record Ids that match no record of the object that can be read */
      missingIds?: number;
    }
  /** Too large to count up front, or the count failed */
  | { status: 'unknown'; upTo?: number; error?: string };

/** Every record counts once, however many ways lead to it */
export interface ScopeTotal {
  /** The records that are known to be in the selection */
  minimum: number;
  /** The part of the minimum that does not depend on which records a limit picks */
  certainMinimum: number;
  /** Equal to the minimum when the total is exact. Null while an object is not counted. */
  maximum: number | null;
  /** False when the total depends on which records a limit picks. The minimum and maximum may then both be off. */
  certain: boolean;
  /** The read cannot find more than this, whichever records a limit picks. Null when nothing rules that out. */
  ceiling: number | null;
  /** Objects with records that are not counted */
  uncounted: string[];
}

export interface ScopeCounts {
  /** Keyed by node id. A node that is still being counted is missing. */
  counts: Record<string, ScopeNodeCount>;
  total: ScopeTotal;
}

interface NodeIds {
  ids: string[];
  /** The read is sure to find these same records */
  certain: boolean;
}

/** Distinct records of an object that several nodes bring in */
interface ObjectIds {
  distinct: number;
  certainDistinct: number;
  /** Nodes whose records are part of the distinct number, and whether the read is sure to find the same ones */
  nodes: Map<string, { certain: boolean }>;
}

/** One call to the counter */
interface CountRun {
  signal: AbortSignal | undefined;
  /** Set to 0 to finish what is in progress and leave the rest uncounted */
  remainingRequests: number;
}

/** A node has more records than are followed by Id */
class TooManyRecordsError extends Error {}

/** The call has used up its requests. Says nothing about the node, so it is never remembered. */
class BudgetSpentError extends Error {}

/** The order ends in the record Id, so a limit always picks the same records */
function isFixedOrder(orderBy: string) {
  return /(?:^|,)\s*Id(?:\s+(?:ASC|DESC))?(?:\s+NULLS\s+(?:FIRST|LAST))?\s*$/i.test(orderBy);
}

function isPickedByLimit({ via }: ScopeNode) {
  const hasLimit = via.kind === 'root' ? !via.ids?.length && !!via.limit : via.kind === 'child' && !!via.limitPerParent;
  return hasLimit && via.kind !== 'parent' && !isFixedOrder(getLimitOrder(via.orderBy));
}

/** The most records a node can have by its limits alone, or null */
function getStructuralCeiling(path: ScopeNode[]): number | null {
  const { via } = path[path.length - 1];
  if (via.kind === 'root') {
    return via.ids?.length || via.limit || null;
  }
  const parentCeiling = getStructuralCeiling(path.slice(0, -1));
  if (via.kind === 'parent' || parentCeiling === null) {
    return parentCeiling;
  }
  return via.limitPerParent ? parentCeiling * via.limitPerParent : null;
}

function addOrNull(first: number | null, second: number | null) {
  return first === null || second === null ? null : first + second;
}

/** Adds up node counts. Without `objectIds`, objects that occur more than once get a range. */
function getTotal(paths: ScopeNode[][], counts: Record<string, ScopeNodeCount>, objectIds: Map<string, ObjectIds>): ScopeTotal {
  const bySobject = new Map<string, ScopeNode[][]>();
  paths.forEach((path) => {
    const { sobject } = path[path.length - 1];
    bySobject.set(sobject, [...(bySobject.get(sobject) ?? []), path]);
  });
  const total: ScopeTotal = { minimum: 0, certainMinimum: 0, maximum: 0, certain: true, ceiling: 0, uncounted: [] };
  bySobject.forEach((objectPaths, sobject) => {
    const known = objectIds.get(sobject);
    let minimum = known?.distinct ?? 0;
    let certainMinimum = known?.certainDistinct ?? 0;
    let maximum: number | null = known?.distinct ?? 0;
    let ceiling: number | null = 0;
    let certain = true;
    let isUncounted = false;
    objectPaths.forEach((path) => {
      const { id } = path[path.length - 1];
      const nodeCount = counts[id];
      if (nodeCount?.status !== 'counted') {
        isUncounted = true;
        maximum = addOrNull(maximum, nodeCount?.upTo ?? null);
        ceiling = addOrNull(ceiling, getStructuralCeiling(path));
        return;
      }
      minimum = Math.max(minimum, nodeCount.count);
      if (nodeCount.certain) {
        certainMinimum = Math.max(certainMinimum, nodeCount.count);
      }
      ceiling = addOrNull(ceiling, nodeCount.certain ? nodeCount.count : getStructuralCeiling(path));
      // How much two nodes overlap depends on which records they have, not only on how many
      const hasCertainRecords = objectPaths.length === 1 || (known?.nodes.get(id)?.certain ?? !path.some(isPickedByLimit));
      certain = certain && nodeCount.certain && hasCertainRecords;
      if (!known?.nodes.has(id)) {
        maximum = addOrNull(maximum, nodeCount.count);
      }
    });
    total.minimum += minimum;
    total.certainMinimum += certainMinimum;
    total.maximum = addOrNull(total.maximum, maximum);
    total.ceiling = addOrNull(total.ceiling, certain ? (maximum ?? ceiling) : ceiling);
    total.certain = total.certain && certain;
    if (isUncounted) {
      total.uncounted.push(sobject);
    }
  });
  return total;
}

function joinConditions(conditions: (string | undefined)[]) {
  return conditions
    .filter(Boolean)
    .map((condition) => `(${condition})`)
    .join(' AND ');
}

/**
 * Counts what a selection will read, without reading the records. Follows the same filters, limits and lookups as
 * `runExtract`, by record Id where a single query cannot express it. Results are kept per node, so a change to one part
 * of the selection does not count the rest again. Use a new counter to see changes made in the org.
 */
export class ScopeCounter {
  private cache = new Map<string, { promise: Promise<unknown>; run: CountRun; settled: boolean }>();
  private activeRequests = 0;
  private waiting: (() => void)[] = [];

  constructor(private source: OrgClient) {}

  /** Counts every node. `onProgress` is called after each one with what is known so far. */
  async countScope(
    roots: ScopeNode[],
    {
      signal,
      stopAbove = Number.POSITIVE_INFINITY,
      onProgress,
    }: {
      signal?: AbortSignal;
      /** Leaves the rest uncounted once the selection is certain to hold more records than this */
      stopAbove?: number;
      onProgress?: (progress: ScopeCounts) => void;
    } = {},
  ): Promise<ScopeCounts> {
    assertRecordIds(roots);
    const run: CountRun = { signal, remainingRequests: MAX_SCOPE_REQUESTS };
    const paths = this.getPaths(roots);
    const counts: Record<string, ScopeNodeCount> = {};
    await Promise.all(
      paths.map(async (path) => {
        counts[path[path.length - 1].id] = await this.countNode(path, run);
        const total = getTotal(paths, counts, new Map());
        if (total.certainMinimum > stopAbove) {
          run.remainingRequests = 0;
        }
        onProgress?.({ counts: { ...counts }, total });
      }),
    );
    return { counts, total: getTotal(paths, counts, await this.getObjectIds(paths, counts, run)) };
  }

  /**
   * Counts what adding each relation to a node would bring in, keyed by the id the new node would get. A node that is not
   * a root is given with the nodes above it, starting at its root. Every relation costs at least one request, so pass the
   * ones that are worth showing.
   */
  async countRelated(
    target: ScopeNode | ScopeNode[],
    /** `via` when the relation is added with a filter or a limit */
    relations: (Pick<RelatedOption, 'kind' | 'sobject' | 'field'> & { via?: ScopeNode['via'] })[],
    { signal, onCount }: { signal?: AbortSignal; onCount?: (nodeId: string, count: ScopeNodeCount) => void } = {},
  ): Promise<Record<string, ScopeNodeCount>> {
    const run: CountRun = { signal, remainingRequests: MAX_SCOPE_REQUESTS + relations.length };
    const path = Array.isArray(target) ? target : [target];
    const counts: Record<string, ScopeNodeCount> = {};
    await Promise.all(
      relations.map(async ({ kind, sobject, field, via = { kind, field } }) => {
        const id = getScopeNodeId(path[path.length - 1].id, kind, sobject, field);
        counts[id] = await this.countNode([...path, { id, sobject, via, children: [] }], run);
        onCount?.(id, counts[id]);
      }),
    );
    return counts;
  }

  /** Every node with the nodes above it, starting at its root. The ones nearest to a root come first. */
  private getPaths(roots: ScopeNode[]): ScopeNode[][] {
    const visit = (node: ScopeNode, above: ScopeNode[]): ScopeNode[][] => {
      const path = [...above, node];
      return [path, ...node.children.flatMap((child) => visit(child, path))];
    };
    return roots.flatMap((root) => visit(root, [])).sort((pathA, pathB) => pathA.length - pathB.length);
  }

  private async countNode(path: ScopeNode[], run: CountRun): Promise<ScopeNodeCount> {
    try {
      return await this.remember('count', path, run, () => this.readCount(path, run));
    } catch (ex) {
      run.signal?.throwIfAborted();
      const { via } = path[path.length - 1];
      return {
        status: 'unknown',
        ...(via.kind === 'root' && via.ids?.length ? { upTo: new Set(via.ids.map(to18)).size } : {}),
        ...(ex instanceof BudgetSpentError ? {} : { error: ex instanceof Error ? ex.message : String(ex) }),
      };
    }
  }

  /** The distinct records of each object that is in the selection more than once */
  private async getObjectIds(paths: ScopeNode[][], counts: Record<string, ScopeNodeCount>, run: CountRun) {
    const output = new Map<string, ObjectIds>();
    for (const sobject of new Set(paths.map((path) => path[path.length - 1].sobject))) {
      const objectPaths = paths.filter((path) => path[path.length - 1].sobject === sobject);
      if (objectPaths.length < 2) {
        continue;
      }
      const distinct = new Set<string>();
      const certainDistinct = new Set<string>();
      const nodes: ObjectIds['nodes'] = new Map();
      await Promise.all(
        objectPaths.map(async (path) => {
          const { id } = path[path.length - 1];
          if (counts[id].status !== 'counted') {
            return;
          }
          // Without the Ids the total becomes a range, so a failure here is no reason to lose the counts
          const nodeRecords = await this.getIds(path, run).catch(() => null);
          if (nodeRecords) {
            nodes.set(id, { certain: nodeRecords.certain });
            nodeRecords.ids.forEach((recordId) => {
              distinct.add(recordId);
              if (nodeRecords.certain) {
                certainDistinct.add(recordId);
              }
            });
          }
        }),
      );
      run.signal?.throwIfAborted();
      output.set(sobject, { distinct: distinct.size, certainDistinct: certainDistinct.size, nodes });
    }
    return output;
  }

  private async readCount(path: ScopeNode[], run: CountRun): Promise<ScopeNodeCount> {
    const { via, sobject } = path[path.length - 1];
    if (via.kind === 'root' && via.ids?.length) {
      const pastedIds = new Set(via.ids.map(to18));
      const found = await this.getIds(path, run);
      return found
        ? { status: 'counted', count: found.ids.length, certain: true, missingIds: pastedIds.size - found.ids.length }
        : { status: 'unknown', upTo: pastedIds.size };
    }
    if (via.kind === 'child' && via.limitPerParent) {
      return this.countLimitedChildren(path, run);
    }
    const result = await this.evaluate(path, run, async (tails) => {
      let count = 0;
      for (const tail of tails) {
        count += await this.request(run, () => this.source.count(`SELECT COUNT() FROM ${sobject} ${tail}`.trim()));
      }
      return count;
    });
    if (!result) {
      return { status: 'unknown' };
    }
    const count = via.kind === 'root' && via.limit ? Math.min(result.value, via.limit) : result.value;
    return { status: 'counted', count, certain: result.certain };
  }

  /** Counts the children per parent, so each parent adds no more than the limit */
  private async countLimitedChildren(path: ScopeNode[], run: CountRun): Promise<ScopeNodeCount> {
    const { via, sobject } = path[path.length - 1];
    const parents = await this.getIds(path.slice(0, -1), run);
    if (!parents || via.kind !== 'child' || !via.limitPerParent) {
      return { status: 'unknown' };
    }
    const { field, where, limitPerParent } = via;
    const parentChunks = chunkValues(parents.ids, IDS_PER_REQUEST);
    this.reserve(run, parentChunks.length);
    try {
      let count = 0;
      for (const parentIds of parentChunks) {
        const tail = await this.getTail(sobject, [`${field} IN (${quoteIds(parentIds)})`, cleanWhere(where)]);
        await this.queryPages(`SELECT ${field}, COUNT(Id) total FROM ${sobject} ${tail} GROUP BY ${field}`, run, (groups) =>
          groups.forEach(({ total }) => (count += Math.min(Number(total), limitPerParent))),
        );
      }
      return { status: 'counted', count, certain: parents.certain };
    } catch {
      // Not every lookup can be grouped by, in which case the children themselves are looked up
      run.signal?.throwIfAborted();
      const children = await this.getIds(path, run);
      return children ? { status: 'counted', count: children.ids.length, certain: parents.certain } : { status: 'unknown' };
    }
  }

  /** The Ids of a node's records, or null when there are too many to follow */
  private getIds(path: ScopeNode[], run: CountRun): Promise<NodeIds | null> {
    return this.remember('ids', path, run, async () => {
      try {
        return await this.readIds(path, run);
      } catch (ex) {
        if (ex instanceof TooManyRecordsError) {
          return null;
        }
        throw ex;
      }
    });
  }

  private async readIds(path: ScopeNode[], run: CountRun): Promise<NodeIds | null> {
    const { via, sobject } = path[path.length - 1];
    if (via.kind === 'child' && via.limitPerParent) {
      return this.readLimitedChildren(path, run);
    }
    const orderAndLimit =
      via.kind === 'root' && !via.ids?.length && via.limit ? ` ORDER BY ${getLimitOrder(via.orderBy)} LIMIT ${via.limit}` : '';
    const result = await this.evaluate(path, run, async (tails) => {
      const ids = new Set<string>();
      for (const tail of tails) {
        await this.collectIds(`SELECT Id FROM ${sobject} ${tail}${orderAndLimit}`.trim(), ids, run);
      }
      return Array.from(ids);
    });
    if (!result) {
      return null;
    }
    // A limit that is not reached picks nothing
    const mayPickOthers = isPickedByLimit(path[path.length - 1]) && via.kind === 'root' && result.value.length >= (via.limit ?? 0);
    return { ids: result.value, certain: result.certain && !mayPickOthers };
  }

  private async readLimitedChildren(path: ScopeNode[], run: CountRun): Promise<NodeIds | null> {
    const { via, sobject } = path[path.length - 1];
    const parent = path[path.length - 2];
    const parents = await this.getIds(path.slice(0, -1), run);
    if (!parents || via.kind !== 'child' || !via.limitPerParent) {
      return null;
    }
    const { field, limitPerParent } = via;
    const where = cleanWhere(via.where);
    const orderAndLimit = ` ORDER BY ${getLimitOrder(via.orderBy)} LIMIT ${limitPerParent}`;
    const relationshipName = getLimitedRelationshipName(await this.source.describe(parent.sobject), { sobject, field, limitPerParent });
    const parentChunks = relationshipName ? chunkValues(parents.ids, getParentsPerLimitedQuery(limitPerParent)) : [];
    /** Parents whose children take a query of their own */
    const singleParents = relationshipName ? [] : parents.ids;
    const ids = new Set<string>();
    const assertWithinBudget = () => {
      if (parentChunks.length + singleParents.length > MAX_NODE_REQUESTS || ids.size > MAX_WALKED_IDS) {
        throw new TooManyRecordsError();
      }
    };
    assertWithinBudget();
    this.reserve(run, parentChunks.length + singleParents.length);
    const nestedTail = `${await this.getTail(sobject, [where])}${orderAndLimit}`.trim();
    for (const parentIds of parentChunks) {
      const { childIds, incompleteParents } = await this.request(run, () =>
        readLimitedChildIds(this.source, parent.sobject, relationshipName as string, nestedTail, parentIds, run.signal),
      );
      childIds.forEach((id) => ids.add(id));
      singleParents.push(...incompleteParents);
      assertWithinBudget();
      this.reserve(run, incompleteParents.length);
    }
    for (const parentId of singleParents) {
      const tail = await this.getTail(sobject, [`${field} = ${quoteIds([parentId])}`, where]);
      await this.collectIds(`SELECT Id FROM ${sobject} ${tail}${orderAndLimit}`, ids, run);
    }
    return { ids: Array.from(ids), certain: parents.certain && isFixedOrder(getLimitOrder(via.orderBy)) };
  }

  /**
   * Runs a node's queries. Together they select its records, each record once. One query is enough below a root that is
   * defined by a filter. Salesforce refuses some of those, and then the node is reached through the Ids of its parent
   * node, as when the records are read. Null when that takes too many requests.
   */
  private async evaluate<T>(
    path: ScopeNode[],
    run: CountRun,
    send: (tails: string[]) => Promise<T>,
  ): Promise<{ value: T; certain: boolean } | null> {
    const node = path[path.length - 1];
    const parent = path.length > 1 ? path[path.length - 2] : null;
    const { via, sobject } = node;
    const ownWhere = via.kind === 'child' ? cleanWhere(via.where) : '';
    const sendAll = async (conditions: string[]) => {
      this.reserve(run, conditions.length);
      return send(await Promise.all(conditions.map((condition) => this.getTail(sobject, [condition, ownWhere]))));
    };
    if (via.kind === 'root') {
      const conditions = via.ids?.length
        ? chunkValues(Array.from(new Set(via.ids.map(to18))), IDS_PER_REQUEST).map((ids) => `Id IN (${quoteIds(ids)})`)
        : [cleanWhere(via.where)];
      return conditions.length > MAX_NODE_REQUESTS ? null : { value: await sendAll(conditions), certain: true };
    }
    if (!parent) {
      return null;
    }
    if (isFilterDefinedRoot(parent) && parent.via.kind === 'root') {
      const parentTail = await this.getTail(parent.sobject, [cleanWhere(parent.via.where)]);
      const condition =
        via.kind === 'child'
          ? `${via.field} IN (SELECT Id FROM ${parent.sobject} ${parentTail})`
          : `Id IN (SELECT ${via.field} FROM ${parent.sobject} ${parentTail})`;
      try {
        return { value: await sendAll([condition]), certain: true };
      } catch (ex) {
        run.signal?.throwIfAborted();
        if (ex instanceof TooManyRecordsError || ex instanceof BudgetSpentError) {
          throw ex;
        }
      }
    }
    const parents = await this.getIds(path.slice(0, -1), run);
    if (!parents) {
      return null;
    }
    const relatedIds =
      via.kind === 'child' ? parents.ids : await this.readLookupValues(parent.sobject, via.field, sobject, parents.ids, run);
    const field = via.kind === 'child' ? via.field : 'Id';
    const conditions = chunkValues(relatedIds, IDS_PER_REQUEST).map((ids) => `${field} IN (${quoteIds(ids)})`);
    return { value: await sendAll(conditions), certain: parents.certain };
  }

  /** The records of `referencedSobject` that a lookup points at */
  private async readLookupValues(
    sobject: string,
    field: string,
    referencedSobject: string,
    ids: string[],
    run: CountRun,
  ): Promise<string[]> {
    const { keyPrefix } = await this.source.describe(referencedSobject);
    const values = new Set<string>();
    this.reserve(run, chunkValues(ids).length);
    await this.request(run, () =>
      fetchByIds(
        this.source,
        sobject,
        ['Id', field],
        ids,
        async (records) => {
          run.signal?.throwIfAborted();
          records.forEach(({ [field]: value }) => {
            if (looksLikeId(value) && (!keyPrefix || getKeyPrefix(value) === keyPrefix)) {
              values.add(value);
            }
          });
        },
        run.signal,
      ),
    );
    return Array.from(values);
  }

  /** WHERE clause with the condition the object itself imposes, e.g. no converted leads */
  private async getTail(sobject: string, conditions: (string | undefined)[]) {
    const where = joinConditions([getSourceFilter(sobject, await this.source.describe(sobject))?.where, ...conditions]);
    return where ? `WHERE ${where}` : '';
  }

  private async collectIds(soql: string, ids: Set<string>, run: CountRun) {
    await this.queryPages(soql, run, (records) => {
      records.forEach(({ Id }) => ids.add(Id));
      // Thrown between pages, so an object with millions of records costs a few requests
      if (ids.size > MAX_WALKED_IDS) {
        throw new TooManyRecordsError();
      }
    });
  }

  private queryPages(soql: string, run: CountRun, onPage: (records: SfRecord[]) => void) {
    let isFirstPage = true;
    return this.request(run, () =>
      this.source.queryPages(
        soql,
        async (records) => {
          run.signal?.throwIfAborted();
          // How many pages there are is not known in advance, so they count once they arrive
          run.remainingRequests -= isFirstPage ? 0 : 1;
          isFirstPage = false;
          onPage(records);
        },
        { signal: run.signal },
      ),
    );
  }

  /** Sets the requests of a node aside before the first is sent, so no node is given up on halfway */
  private reserve(run: CountRun, requests: number) {
    if (run.remainingRequests < requests) {
      throw new BudgetSpentError();
    }
    run.remainingRequests -= requests;
  }

  /** Waits for a free slot. Must not be nested. */
  private async request<T>({ signal }: CountRun, send: () => Promise<T>): Promise<T> {
    if (this.activeRequests >= MAX_CONCURRENT_REQUESTS) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.activeRequests++;
    }
    let onAbort: () => void = () => undefined;
    try {
      signal?.throwIfAborted();
      // Not every request can be cancelled. One that nobody waits for anymore must not hold up the next count.
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal?.reason);
        signal?.addEventListener('abort', onAbort);
      });
      return await Promise.race([send(), aborted]);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      const next = this.waiting.shift();
      if (next) {
        next();
      } else {
        this.activeRequests--;
      }
    }
  }

  /**
   * Keeps finished results for as long as the counter lives. Work in progress is only shared within one
   * call, so cancelling one does not fail another. A failure is not kept.
   */
  private remember<T>(kind: string, path: ScopeNode[], run: CountRun, compute: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([kind, path.map(({ sobject, via }) => [sobject, via])]);
    const cached = this.cache.get(key);
    if (cached && (cached.settled || cached.run === run)) {
      return cached.promise as Promise<T>;
    }
    const entry = { promise: compute(), run, settled: false };
    this.cache.set(key, entry);
    entry.promise.then(
      () => (entry.settled = true),
      () => this.cache.get(key) === entry && this.cache.delete(key),
    );
    return entry.promise;
  }
}
