import type { DescribeSObjectResult } from '@jetstream/types';
import type { PreviousRead } from './carry-over';
import type { EngineContext } from './context';
import { checkpoint } from './context';
import { getRequestedFields, maskRecord } from './mask';
import { assertRecordIds, flattenScope, getReferencePolicy } from './recipe';
import { saveSourceSnapshot } from './snapshot';
import { chunkValues, cleanWhere, getKeyPrefix, getLimitOrder, looksLikeId, quoteIds, splitSelectFields, to18 } from './soql';
import type {
  LedgerRecord,
  LedgerReference,
  LedgerRun,
  MissingIds,
  ObjectPlan,
  ObjectStats,
  OrgClient,
  QueryOptions,
  ScopeNode,
  SfRecord,
} from './types';

const STAGING_CHUNK_RECORDS = 2000;
const STAGING_CHUNK_CHARS = 4_000_000;
const ID_CHUNK_SIZE = 10_000;
/** Salesforce returns the rows of a child sub-select in pages, so a request is kept to what fits in the first */
const MAX_NESTED_ROWS = 2000;
const MAX_NESTED_LIMIT = 200;
const MAX_PICKLIST_VALUES_TRACKED = 200;
const PICKLIST_TYPES = new Set(['picklist', 'multipicklist']);

export class MigrationLimitError extends Error {
  /** Stored on the run, so the screen can offer a smaller selection instead of reading again */
  readonly code = 'RECORD_LIMIT';

  constructor(message: string) {
    super(message);
    this.name = 'MigrationLimitError';
  }
}

/**
 * Runs a query whose field list may be too long for one request. The first part of the fields is read with the
 * given filter, the rest by Id, and the rows are merged before they are handed over.
 */
export async function queryWide(
  client: OrgClient,
  sobject: string,
  fields: string[],
  tail: string,
  onPage: (records: SfRecord[]) => Promise<void>,
  options: QueryOptions = {},
): Promise<void> {
  const [firstFields, ...otherFieldChunks] = splitSelectFields(fields);
  await client.queryPages(
    `SELECT ${firstFields.join(', ')} FROM ${sobject} ${tail}`.trim(),
    async (records) => {
      if (otherFieldChunks.length && records.length) {
        const byId = new Map(records.map((record) => [record.Id as string, record]));
        for (const idChunk of chunkValues(Array.from(byId.keys()))) {
          for (const fieldChunk of otherFieldChunks) {
            await client.queryPages(
              `SELECT ${fieldChunk.join(', ')} FROM ${sobject} WHERE Id IN (${quoteIds(idChunk)})`,
              async (extraRecords) => {
                extraRecords.forEach((extra) => Object.assign(byId.get(extra.Id) ?? {}, extra));
              },
              { signal: options.signal },
            );
          }
        }
      }
      await onPage(records);
    },
    options,
  );
}

export async function fetchByIds(
  client: OrgClient,
  sobject: string,
  fields: string[],
  ids: string[],
  onPage: (records: SfRecord[]) => Promise<void>,
  signal?: AbortSignal,
  /** A condition the object imposes on every read (`ObjectPlan.sourceFilter`) */
  sourceFilter?: string,
) {
  const filter = sourceFilter ? `(${sourceFilter}) AND ` : '';
  for (const idChunk of chunkValues(Array.from(new Set(ids)))) {
    await queryWide(client, sobject, fields, `WHERE ${filter}Id IN (${quoteIds(idChunk)})`, onPage, { signal });
  }
}

/** Counts, per field, how many records have a value and which picklist values occur. Shown when settings are chosen. */
export function addFieldStats(stats: ObjectStats, fields: { source: string; type: string }[], record: SfRecord) {
  fields.forEach(({ source, type }) => {
    const value = record[source];
    if (value === null || value === undefined || value === '') {
      return;
    }
    const fieldStats = (stats.fields[source] = stats.fields[source] ?? { nonNull: 0, maxLength: 0 });
    fieldStats.nonNull++;
    if (typeof value === 'string') {
      fieldStats.maxLength = Math.max(fieldStats.maxLength, value.length);
      if (PICKLIST_TYPES.has(type)) {
        fieldStats.values = fieldStats.values ?? {};
        value.split(type === 'multipicklist' ? ';' : '\u0000').forEach((item) => {
          const values = fieldStats.values as Record<string, number>;
          if (item in values || Object.keys(values).length < MAX_PICKLIST_VALUES_TRACKED) {
            values[item] = (values[item] ?? 0) + 1;
          }
        });
      }
    }
  });
}

/** How a record is called on the screens, from its stored values */
export function getRecordName(nameField: string | null, record: SfRecord): string {
  return (nameField && record[nameField] ? String(record[nameField]) : '') || record.Id;
}

/** Buffers the records of one object and writes them out as staging chunks with their ledger rows */
class StagingWriter {
  private buffer: SfRecord[] = [];
  private bufferChars = 0;
  private bufferedIds = new Set<string>();
  private bufferedReused = 0;
  private nextChunk: number | null = null;
  private lookupFields: ObjectPlan['fields'];
  /** Everything that is read, counted per field */
  private readFields: { source: string; type: string }[];

  constructor(
    private context: EngineContext,
    private objectPlan: ObjectPlan,
    private stats: ObjectStats,
    /** Records staged so far across every object of the run, which is what the record limit applies to */
    private getTotalStaged: () => number,
    private getRunPatch: (reusedCount: number) => Partial<LedgerRun>,
  ) {
    const { queryFields, candidateFields, sobject } = objectPlan;
    const types = getFieldTypes(context, sobject);
    this.lookupFields = candidateFields.filter(({ role, source }) => role !== 'value' && queryFields.includes(source));
    this.readFields = queryFields.filter((source) => source !== 'Id').map((source) => ({ source, type: types[source] ?? 'string' }));
  }

  /** Adds the records that are not staged yet. Reused ones come from an earlier read and are masked already. */
  async add(records: SfRecord[], isReused = false): Promise<void> {
    if (!records.length) {
      return;
    }
    const existing = await this.context.ledger.getRecords(records.map(({ Id }) => Id));
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      if (existing[i] || this.bufferedIds.has(record.Id)) {
        continue;
      }
      if (isReused) {
        this.bufferedReused++;
      } else {
        maskRecord(this.objectPlan.sobject, this.objectPlan, record);
      }
      this.buffer.push(record);
      this.bufferedIds.add(record.Id);
      this.bufferChars += JSON.stringify(record).length;
      if (this.buffer.length >= STAGING_CHUNK_RECORDS || this.bufferChars >= STAGING_CHUNK_CHARS) {
        await this.flush();
      }
    }
  }

  async flush(): Promise<void> {
    if (!this.buffer.length) {
      return;
    }
    const { ledger, staging, plan, recipe } = this.context;
    const { sobject, nameField } = this.objectPlan;
    if (this.nextChunk === null) {
      const chunks = await staging.listChunks('source', sobject);
      this.nextChunk = chunks.length ? chunks[chunks.length - 1] + 1 : 0;
    }
    const chunk = this.nextChunk++;
    const records = this.buffer;
    const reusedCount = this.bufferedReused;
    this.buffer = [];
    this.bufferedReused = 0;
    this.bufferChars = 0;
    this.bufferedIds = new Set();

    if (this.getTotalStaged() + records.length > recipe.options.maxRecords) {
      throw new MigrationLimitError(
        `This migration is limited to ${recipe.options.maxRecords.toLocaleString()} records. Narrow the selection and read the records again.`,
      );
    }

    // The chunk is written before its ledger rows, so a ledger row never points at data that is not there
    await staging.writeChunk('source', sobject, chunk, records);
    const ledgerRows: LedgerRecord[] = records.map((record, row) => ({
      sourceId: record.Id,
      sobject,
      chunk,
      row,
      name: getRecordName(nameField, record),
      state: 'pending',
      action: 'none',
      targetId: null,
      attempts: 0,
    }));

    const referenceCounts = new Map<string, Map<string, number>>();
    records.forEach((record) => {
      addFieldStats(this.stats, this.readFields, record);
      this.lookupFields.forEach(({ source }) => {
        const value = record[source];
        if (looksLikeId(value)) {
          const usedBy = referenceCounts.get(value) ?? new Map<string, number>();
          const key = `${sobject}.${source}`;
          usedBy.set(key, (usedBy.get(key) ?? 0) + 1);
          referenceCounts.set(value, usedBy);
        }
      });
    });
    this.stats.staged += records.length;

    // Every lookup value is recorded as a possible outside reference; the ones that turn out to be migrated records
    // are removed once extraction has finished.
    const referencedIds = Array.from(referenceCounts.keys());
    const existingReferences = await ledger.getReferences(referencedIds);
    const references: LedgerReference[] = referencedIds.map((sourceId, i) => {
      const existing = existingReferences[i];
      const usedBy = { ...existing?.usedBy };
      referenceCounts.get(sourceId)?.forEach((count, key) => {
        usedBy[key] = (usedBy[key] ?? 0) + count;
      });
      return (
        existing
          ? { ...existing, usedBy }
          : {
              sourceId,
              sobject: plan.keyPrefixes[getKeyPrefix(sourceId)] ?? 'Unknown',
              identity: {},
              targetId: null,
              method: 'none',
              state: 'unresolved',
              usedBy,
            }
      ) as LedgerReference;
    });
    // Saved together with the counts, so a read that is paused or cut off continues from a complete state
    await ledger.commitStaged(ledgerRows, references, this.getRunPatch(reusedCount));
  }
}

/** Writes the Ids reached by one scope node to staging, so child nodes can be driven from them without holding them in memory */
class NodeIdWriter {
  private buffer: string[] = [];
  chunkCount = 0;

  constructor(
    private context: EngineContext,
    private name: string,
  ) {}

  async add(ids: string[]) {
    this.buffer.push(...ids);
    while (this.buffer.length >= ID_CHUNK_SIZE) {
      await this.write(this.buffer.splice(0, ID_CHUNK_SIZE));
    }
  }

  async flush() {
    if (this.buffer.length) {
      await this.write(this.buffer.splice(0));
    }
  }

  private async write(ids: string[]) {
    await this.context.staging.writeChunk('ids', this.name, this.chunkCount++, [{ ids }]);
  }
}

async function forEachNodeIdChunk(context: EngineContext, name: string, chunkCount: number, callback: (ids: string[]) => Promise<void>) {
  for (let chunk = 0; chunk < chunkCount; chunk++) {
    const [{ ids }] = await context.staging.readChunk('ids', name, chunk);
    await callback(ids);
  }
}

/** Reads one field from staged records, by source Id */
async function readStagedValues(context: EngineContext, sobject: string, ids: string[], field: string): Promise<unknown[]> {
  const ledgerRows = await context.ledger.getRecords(ids);
  const byChunk = new Map<number, number[]>();
  ledgerRows.forEach((ledgerRow) => {
    if (ledgerRow && ledgerRow.sobject === sobject) {
      byChunk.set(ledgerRow.chunk, [...(byChunk.get(ledgerRow.chunk) ?? []), ledgerRow.row]);
    }
  });
  const values: unknown[] = [];
  for (const [chunk, rows] of byChunk) {
    const records = await context.staging.readChunk('source', sobject, chunk);
    rows.forEach((row) => values.push(records[row]?.[field]));
  }
  return values;
}

function getFieldTypes(context: EngineContext, sobject: string): Record<string, string> {
  const output: Record<string, string> = {};
  context.sourceDescribes[sobject]?.fields.forEach(({ name, type }) => {
    output[name] = type;
  });
  return output;
}

/** True when the node's records are defined by a filter alone, so a child can be read with one query instead of by parent Id */
export function isFilterDefinedRoot(node: ScopeNode) {
  return node.via.kind === 'root' && !node.via.ids?.length && !node.via.limit;
}

/**
 * A LIMIT in a child sub-select applies per parent, which a plain query on the child cannot express. Null when the
 * children have to be read parent by parent: the limit is too large, or the relationship has no name.
 */
export function getLimitedRelationshipName(
  parentDescribe: DescribeSObjectResult | undefined,
  { sobject, field, limitPerParent }: { sobject: string; field: string; limitPerParent: number },
): string | null {
  if (limitPerParent > MAX_NESTED_LIMIT) {
    return null;
  }
  return (
    parentDescribe?.childRelationships.find(
      ({ childSObject, field: childField, relationshipName }) => childSObject === sobject && childField === field && relationshipName,
    )?.relationshipName ?? null
  );
}

export function getParentsPerLimitedQuery(limitPerParent: number) {
  return Math.min(200, Math.floor(MAX_NESTED_ROWS / limitPerParent));
}

/** The Ids of the children a limit per parent lets through, and the parents whose children did not all fit in the response */
export async function readLimitedChildIds(
  source: OrgClient,
  parentSobject: string,
  relationshipName: string,
  /** The conditions, order and limit of the children */
  childTail: string,
  parentIds: string[],
  signal?: AbortSignal,
) {
  const childIds: string[] = [];
  const incompleteParents: string[] = [];
  await source.queryPages(
    `SELECT Id, (SELECT Id FROM ${relationshipName} ${childTail}) FROM ${parentSobject} WHERE Id IN (${quoteIds(parentIds)})`,
    async (parents) => {
      parents.forEach((parentRecord) => {
        const children = parentRecord[relationshipName];
        if (children && children.done === false) {
          incompleteParents.push(parentRecord.Id);
        } else {
          (children?.records ?? []).forEach((child: SfRecord) => childIds.push(child.Id));
        }
      });
    },
    { signal },
  );
  return { childIds, incompleteParents };
}

export interface NodeState {
  name: string;
  idChunks: number;
  /** Its records are from an earlier read, so its filter may give other ones by now */
  isFromBefore?: boolean;
}

const MAX_MISSING_IDS_LISTED = 5;

async function extractNode(
  context: EngineContext,
  node: ScopeNode,
  parent: ScopeNode | null,
  nodeStates: Map<string, NodeState>,
  name: string,
  getWriter: (sobject: string) => StagingWriter,
  previous: PreviousRead | null,
): Promise<{ idChunks: number; missingIds: MissingIds | null }> {
  const source = context.source as OrgClient;
  const objectPlan = context.plan.objects[node.sobject];
  const writer = getWriter(node.sobject);
  const idWriter = new NodeIdWriter(context, name);
  const fields = getRequestedFields(objectPlan);
  const signal = context.signal;
  let extracted = 0;
  const { via } = node;
  /** The Ids that were selected and not found yet */
  const missingIds = new Set(via.kind === 'root' ? via.ids?.map(to18) : []);
  const selectedCount = missingIds.size;

  const addPage = async (records: SfRecord[], isReused: boolean) => {
    checkpoint(context);
    await idWriter.add(records.map(({ Id }) => Id));
    await writer.add(records, isReused);
    records.forEach(({ Id }) => missingIds.delete(to18(Id)));
    extracted += records.length;
    context.progress({ step: 'extract', sobject: node.sobject, done: extracted });
  };
  const onPage = (records: SfRecord[]) => addPage(records, false);
  const onReused = (records: SfRecord[]) => addPage(records, true);

  // Conditions the object itself imposes (e.g. no converted leads) apply to every way its records are read
  const withObjectFilter = (tail: string) => {
    if (!objectPlan.sourceFilter) {
      return tail;
    }
    return /^WHERE /i.test(tail)
      ? tail.replace(/^WHERE /i, `WHERE (${objectPlan.sourceFilter}) AND `)
      : `WHERE ${objectPlan.sourceFilter} ${tail}`.trim();
  };
  const fetchIds = (ids: string[]) => fetchByIds(source, node.sobject, fields, ids, onPage, signal, objectPlan.sourceFilter);

  /** Which records these are does not depend on their values, so the ones that were read before are not read again */
  const readIds = async (ids: string[]) => fetchIds(previous ? await previous.readByIds(node.sobject, ids, onReused) : ids);

  const queryWithBulkChoice = async (rawTail: string) => {
    const tail = withObjectFilter(rawTail);
    const threshold = context.recipe.options.bulkQueryThreshold;
    let preferBulk = false;
    if (threshold > 0 && source.supportsBulkQuery) {
      try {
        // ORDER BY and LIMIT have no place in a count
        const countTail = tail.replace(/\sORDER BY[\s\S]*$/i, '').replace(/\sLIMIT \d+$/i, '');
        preferBulk = (await source.count(`SELECT COUNT() FROM ${node.sobject} ${countTail}`)) >= threshold;
      } catch {
        preferBulk = false;
      }
    }
    await queryWide(source, node.sobject, fields, tail, onPage, { signal, preferBulk, fieldTypes: getFieldTypes(context, node.sobject) });
  };

  let isFromBefore = false;
  const parentIdState = parent ? nodeStates.get(parent.id) : undefined;
  if (await previous?.readNode(node, parentIdState, onReused)) {
    isFromBefore = true;
  } else if (via.kind === 'root') {
    if (via.ids?.length) {
      await readIds(via.ids);
    } else {
      const where = cleanWhere(via.where);
      // In brackets, so an OR in the user's filter cannot escape a condition added in front of it
      // Without a limit every record is read, so the order makes no difference
      const orderBy = via.limit ? getLimitOrder(via.orderBy) : '';
      const tail = [where ? `WHERE (${where})` : '', orderBy ? `ORDER BY ${orderBy}` : '', via.limit ? `LIMIT ${via.limit}` : '']
        .filter(Boolean)
        .join(' ');
      await queryWithBulkChoice(tail);
    }
  } else if (via.kind === 'child' && parent) {
    const parentState = nodeStates.get(parent.id) as NodeState;
    const childWhere = cleanWhere(via.where);
    const filterSuffix = `${childWhere ? ` AND (${childWhere})` : ''}${via.orderBy ? ` ORDER BY ${via.orderBy}` : ''}`;
    let pushedDown = false;
    // The children have to belong to the parents that are stored, not to the ones the filter gives now
    if (isFilterDefinedRoot(parent) && parent.via.kind === 'root' && !via.limitPerParent && !parentState.isFromBefore) {
      // One query for the whole node. Salesforce rejects some shapes (a filter that already has a sub-select, a
      // polymorphic lookup), in which case the records are read parent by parent instead.
      const parentWhere = [context.plan.objects[parent.sobject]?.sourceFilter, cleanWhere(parent.via.where)]
        .filter(Boolean)
        .map((condition) => `(${condition})`)
        .join(' AND ');
      try {
        await queryWithBulkChoice(
          `WHERE ${via.field} IN (SELECT Id FROM ${parent.sobject}${parentWhere ? ` WHERE ${parentWhere}` : ''})${filterSuffix}`,
        );
        pushedDown = true;
      } catch (ex) {
        if (signal.aborted || extracted > 0) {
          throw ex;
        }
        context.logger.info('Child query could not be pushed down, reading by parent Id', { sobject: node.sobject });
      }
    }
    if (!pushedDown) {
      const { limitPerParent } = via;
      const orderBy = ` ORDER BY ${getLimitOrder(via.orderBy)}`;
      const relationshipName = limitPerParent
        ? getLimitedRelationshipName(context.sourceDescribes[parent.sobject], { sobject: node.sobject, field: via.field, limitPerParent })
        : null;
      await forEachNodeIdChunk(context, parentState.name, parentState.idChunks, async (parentIds) => {
        const readParent = (parentId: string) =>
          queryWide(
            source,
            node.sobject,
            fields,
            withObjectFilter(
              `WHERE ${via.field} = ${quoteIds([parentId])}${childWhere ? ` AND (${childWhere})` : ''}${orderBy} LIMIT ${limitPerParent}`,
            ),
            onPage,
            { signal },
          );
        if (limitPerParent && !relationshipName) {
          for (const parentId of parentIds) {
            checkpoint(context);
            await readParent(parentId);
          }
          return;
        }
        const parentsPerQuery = limitPerParent ? getParentsPerLimitedQuery(limitPerParent) : 200;
        for (const idChunk of chunkValues(parentIds, parentsPerQuery)) {
          checkpoint(context);
          if (limitPerParent) {
            const nestedWhere = [objectPlan.sourceFilter, childWhere]
              .filter(Boolean)
              .map((condition) => `(${condition})`)
              .join(' AND ');
            const { childIds, incompleteParents } = await readLimitedChildIds(
              source,
              parent.sobject,
              relationshipName as string,
              `${nestedWhere ? `WHERE ${nestedWhere}` : ''}${orderBy} LIMIT ${limitPerParent}`.trim(),
              idChunk,
              signal,
            );
            await fetchIds(childIds);
            for (const parentId of incompleteParents) {
              await readParent(parentId);
            }
          } else {
            await queryWide(
              source,
              node.sobject,
              fields,
              withObjectFilter(`WHERE ${via.field} IN (${quoteIds(idChunk)})${filterSuffix}`),
              onPage,
              { signal },
            );
          }
        }
      });
    }
  } else if (via.kind === 'parent' && parent) {
    const parentState = nodeStates.get(parent.id) as NodeState;
    const keyPrefix = context.sourceDescribes[node.sobject]?.keyPrefix;
    await forEachNodeIdChunk(context, parentState.name, parentState.idChunks, async (childIds) => {
      checkpoint(context);
      const values = await readStagedValues(context, parent.sobject, childIds, via.field);
      const parentIds = Array.from(
        new Set(values.filter((value): value is string => looksLikeId(value) && (!keyPrefix || getKeyPrefix(value) === keyPrefix))),
      );
      await readIds(parentIds);
    });
  }

  await idWriter.flush();
  nodeStates.set(node.id, { name, idChunks: idWriter.chunkCount, isFromBefore });
  return {
    idChunks: idWriter.chunkCount,
    missingIds: missingIds.size
      ? {
          sobject: node.sobject,
          selected: selectedCount,
          missing: missingIds.size,
          first: Array.from(missingIds).slice(0, MAX_MISSING_IDS_LISTED),
        }
      : null,
  };
}

/** Removes the recorded references that turned out to be records in the migration */
async function pruneReferences(context: EngineContext) {
  const toDelete: string[] = [];
  await context.ledger.iterateReferences({}, async (references) => {
    const records = await context.ledger.getRecords(references.map(({ sourceId }) => sourceId));
    records.forEach((record) => {
      if (record) {
        toDelete.push(record.sourceId);
      }
    });
  });
  for (let i = 0; i < toDelete.length; i += 5000) {
    await context.ledger.deleteReferences(toDelete.slice(i, i + 5000));
  }
}

/**
 * Source org -> staging. Reads every record in scope, node by node, writes it to staging and adds a ledger row.
 * Nothing is held in memory beyond one page, and a restart continues with the first node that did not finish.
 */
export async function runExtract(context: EngineContext, previous: PreviousRead | null = null): Promise<void> {
  const { ledger, recipe, plan } = context;
  if (!context.source) {
    throw new Error('A source org is required to read records');
  }
  assertRecordIds(recipe.roots);
  let run = await ledger.getRun();
  if (run.extract.done) {
    return;
  }
  const stagedCounts: Record<string, number> = {};
  for (const sobject of plan.order) {
    stagedCounts[sobject] = await ledger.countRecords({ sobject });
  }
  const isFresh = !run.extract.nodesDone.length && !(await ledger.countRecords({}));
  const { readFields: previousFields } = run.extract;
  // Undefined for a migration read before this was recorded, where nothing is known about what was left out
  let readFields =
    isFresh || previousFields
      ? {
          ...previousFields,
          ...Object.fromEntries(
            plan.order.map((sobject) => {
              const previous = stagedCounts[sobject] ? previousFields?.[sobject] : undefined;
              return [sobject, previous ?? plan.objects[sobject].queryFields];
            }),
          ),
        }
      : undefined;
  const { masked: previousMasked } = run.extract;
  const masked = {
    ...previousMasked,
    ...Object.fromEntries(
      plan.order
        .filter((sobject) => !stagedCounts[sobject])
        .map((sobject) => [sobject, { masks: plan.objects[sobject].masks, composedFields: plan.objects[sobject].composedFields }]),
    ),
  };
  const userId = context.sourceInfo?.userId;
  run = await ledger.patchRun({
    phase: 'extracting',
    extract: {
      ...run.extract,
      readFields,
      masked,
      readAt: isFresh ? Date.now() : run.extract.readAt,
      readBy: isFresh || run.extract.readBy === userId ? userId : undefined,
    },
  });
  /**
   * A field that was left out for part of the records cannot be copied, so only what every read includes counts. This
   * is saved with the first records that are read without it: an object nothing is added to keeps all of its fields.
   */
  const getExtractToSave = (sobject: string, reusedCount: number) => {
    if (readFields?.[sobject]) {
      const { queryFields } = plan.objects[sobject];
      readFields = { ...readFields, [sobject]: readFields[sobject].filter((fieldName) => queryFields.includes(fieldName)) };
      run = { ...run, extract: { ...run.extract, readFields } };
    }
    if (reusedCount && previous) {
      const { reused, readAt = previous.readAt } = run.extract;
      const reusedCounts = { ...reused, [sobject]: (reused?.[sobject] ?? 0) + reusedCount };
      run = { ...run, extract: { ...run.extract, reused: reusedCounts, readAt: Math.min(readAt, previous.readAt) } };
    }
    return run.extract;
  };
  const stats = { ...run.stats };
  // The ledger is the truth for how much is staged: a read that was interrupted may have stopped before its stats were saved
  for (const sobject of plan.order) {
    const staged = stagedCounts[sobject];
    if (staged) {
      stats[sobject] = { fields: stats[sobject]?.fields ?? {}, staged };
    }
  }
  /** A field that is masked in the records that are there already is masked in the ones that are added */
  const getStagingPlan = (sobject: string): ObjectPlan => {
    const objectPlan = plan.objects[sobject];
    const added = (masked[sobject]?.masks ?? []).filter(({ field }) => !objectPlan.masks.some((rule) => rule.field === field));
    return {
      ...objectPlan,
      masks: [...objectPlan.masks, ...added],
      composedFields: { ...masked[sobject]?.composedFields, ...objectPlan.composedFields },
    };
  };
  const getTotalStaged = () => Object.values(stats).reduce((sum, { staged }) => sum + staged, 0);
  const writers = new Map<string, StagingWriter>();
  const getWriter = (sobject: string) => {
    if (!writers.has(sobject)) {
      stats[sobject] = stats[sobject] ?? { staged: 0, fields: {} };
      writers.set(
        sobject,
        new StagingWriter(context, getStagingPlan(sobject), stats[sobject], getTotalStaged, (reusedCount) => ({
          stats,
          extract: getExtractToSave(sobject, reusedCount),
        })),
      );
    }
    return writers.get(sobject) as StagingWriter;
  };
  const flushAll = async () => {
    for (const writer of writers.values()) {
      await writer.flush();
    }
  };

  const nodes = flattenScope(recipe.roots);
  const nodeStates = new Map<string, NodeState>();
  const idChunks: Record<string, number> = { ...run.extract.idChunks };
  let { missingIds } = run.extract;
  const nodesDone = new Set(run.extract.nodesDone);

  for (let i = 0; i < nodes.length; i++) {
    const { node, parent } = nodes[i];
    const name = `node-${i}`;
    if (nodesDone.has(node.id)) {
      nodeStates.set(node.id, { name, idChunks: idChunks[node.id] ?? 0, isFromBefore: true });
      continue;
    }
    checkpoint(context);
    context.progress({ step: 'extract', sobject: node.sobject, done: 0 });
    const result = await extractNode(context, node, parent, nodeStates, name, getWriter, previous);
    idChunks[node.id] = result.idChunks;
    if (result.missingIds) {
      missingIds = { ...missingIds, [node.id]: result.missingIds };
    }
    // A node's children read its staged records, so everything is on disk before the node counts as done
    await flushAll();
    nodesDone.add(node.id);
    run = await ledger.patchRun({
      stats,
      extract: { ...run.extract, nodesDone: Array.from(nodesDone), idChunks, ...(missingIds ? { missingIds } : {}) },
    });
  }

  // Referenced records the user chose to bring along are added until no new ones turn up
  const bringAlongObjects = plan.order.filter((sobject) => getReferencePolicy(recipe, sobject).mode === 'bringAlong');
  for (let round = run.extract.closureRounds; bringAlongObjects.length; round++) {
    let added = 0;
    for (const sobject of bringAlongObjects) {
      const ids: string[] = [];
      await ledger.iterateReferences({ sobject }, async (references) => {
        ids.push(...references.map(({ sourceId }) => sourceId));
      });
      if (!ids.length) {
        continue;
      }
      const writer = getWriter(sobject);
      const missingIds = previous
        ? await previous.readByIds(sobject, ids, async (records) => {
            checkpoint(context);
            await writer.add(records, true);
            added += records.length;
          })
        : ids;
      await fetchByIds(
        context.source,
        sobject,
        getRequestedFields(plan.objects[sobject]),
        missingIds,
        async (records) => {
          checkpoint(context);
          await writer.add(records);
          added += records.length;
          context.progress({ step: 'extract', sobject, done: added, message: 'Adding referenced records' });
        },
        context.signal,
        plan.objects[sobject].sourceFilter,
      );
      await flushAll();
      // Deleted here, even when the source no longer has the record, so the loop always ends
      await ledger.deleteReferences(ids);
    }
    run = await ledger.patchRun({ stats, extract: { ...run.extract, closureRounds: round + 1 } });
    if (!added) {
      break;
    }
  }

  await pruneReferences(context);
  await saveSourceSnapshot(context);
  await ledger.patchRun({ stats, phase: 'extracted', extract: { ...run.extract, done: true } });
}
