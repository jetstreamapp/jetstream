import type { ChildRelationship } from '@jetstream/types';
import { checkpoint, type EngineContext, getDescribe } from './context';
import { addMs, getElapsedMs, type Moment, now, toServerIso } from './server-clock';
import { quoteIds, to15 } from './soql';
import type { Ledger, SfRecord } from './types';

const PARENTS_PER_QUERY = 200;
/** Salesforce allows twenty child queries inside one query */
const RELATIONSHIPS_PER_QUERY = 20;
/** Of an object with fewer records saved since the run began, those are read once instead of searching it per parent */
const MAX_RECENT_RECORDS = 2000;
/** How long the answer that nothing changed in an object is trusted, when at most a lookup is lost */
const PROBE_VALID_MS = 60 * 1000;
const PARALLEL_PROBES = 5;
const CLOCK_MARGIN_MS = 10 * 60 * 1000;

/** Kept by Salesforce for every record of an object (cases have both CaseHistory and CaseHistory2), so they
 * say nothing about anybody having added something */
const SYSTEM_CHILDREN = /(Share|Feed|History\d*|ChangeEvent|Tag|__ViewStat|__VoteStat)$/;
const SYSTEM_OBJECTS = new Set([
  'AIInsightValue',
  'AIRecordInsight',
  'ActivityHistory',
  'AttachedContentDocument',
  'AttachedContentNote',
  'CaseMilestone',
  'CombinedAttachment',
  'DuplicateRecordItem',
  'EntityMilestone',
  'EntitySubscription',
  'FeedComment',
  'FeedItem',
  'FlowRecordRelation',
  'LookedUpFromActivity',
  'NoteAndAttachment',
  'OpenActivity',
  'OpportunitySplit',
  'OutgoingEmail',
  'OutgoingEmailRelation',
  'ProcessInstance',
  'RecordAction',
  'TopicAssignment',
]);
/**
 * Standard objects whose lookups are checked, next to every custom object and every object of the migration. The many
 * others are only checked when their records would be deleted: they hold settings and data about data.
 */
const COMMON_OBJECTS = new Set([
  'Account',
  'AccountContactRelation',
  'Asset',
  'Campaign',
  'CampaignMember',
  'Case',
  'Contact',
  'Contract',
  'ContractLineItem',
  'EmailMessage',
  'Entitlement',
  'Event',
  'Individual',
  'Lead',
  'Opportunity',
  'OpportunityContactRole',
  'OpportunityLineItem',
  'Order',
  'OrderItem',
  'Pricebook2',
  'PricebookEntry',
  'Product2',
  'Quote',
  'QuoteLineItem',
  'ServiceAppointment',
  'ServiceContract',
  'Task',
  'User',
  'WorkOrder',
  'WorkOrderLineItem',
]);
/** Leaves out the records Salesforce itself creates along with the parent. The filter needs the field to exist. */
const AUTOMATIC_CHILDREN: Record<string, { field: string; where: string }> = {
  AccountContactRelation: { field: 'IsDirect', where: 'IsDirect = false' },
  Contact: { field: 'IsPersonAccount', where: 'IsPersonAccount = false' },
};

const NOT_QUERYABLE_CODES = new Set([
  'EXTERNAL_OBJECT_UNSUPPORTED_EXCEPTION',
  'FUNCTIONALITY_NOT_ENABLED',
  'INSUFFICIENT_ACCESS',
  'INSUFFICIENT_ACCESS_OR_READONLY',
  'INVALID_FIELD',
  'INVALID_QUERY_FILTER_OPERATOR',
  'INVALID_TYPE',
  'INVALID_TYPE_FOR_OPERATION',
  'MALFORMED_QUERY',
  'NOT_FOUND',
]);
/** Not every platform passes the code on. All have the text Salesforce sends with it. */
const NOT_QUERYABLE_MESSAGE =
  /sObject type '\w+' is not supported|No such column|insufficient access|does not support query|implementation restriction|can ?not be filtered/i;

/** What Salesforce answers when a query asks for too much at once. Its parts can still be answered. */
const TOO_LARGE = /QUERY_TOO_COMPLICATED|OPERATION_TOO_LARGE|QUERY_TIMEOUT|too complicated|too large|running for too long/i;

function isTooLarge(ex: unknown) {
  const { errorCode, message } = ex as { errorCode?: string; message?: string };
  return TOO_LARGE.test(errorCode ?? '') || TOO_LARGE.test(message ?? '');
}

/** Asking again gives the same answer. Anything that is not known to be like that may work the next time. */
function isNotQueryable(ex: unknown) {
  const { errorCode, message } = ex as { errorCode?: string; message?: string };
  return NOT_QUERYABLE_CODES.has(errorCode ?? '') || NOT_QUERYABLE_MESSAGE.test(message ?? '');
}

/** A record this undo does not delete itself, and that would be deleted or lose its lookup along with `parentId` */
export interface OtherRecord {
  sobject: string;
  id: string;
  field: string;
  parentId: string;
  /** Salesforce deletes it with the parent. Otherwise only its lookup is emptied. */
  isDeleted: boolean;
}

/** One record can point at several others, and deleting it with one of them was not agreed to for the rest */
export const getOtherKey = ({ id, parentId }: Pick<OtherRecord, 'id' | 'parentId'>) => `${to15(id)}:${to15(parentId)}`;

export interface OthersCheck {
  /** Records that depend on these target records and are not in `ownIds` */
  find(
    sobject: string,
    targetIds: string[],
    onFound: (others: OtherRecord[]) => void,
    /** The records are deleted next, so what Salesforce would delete with them is looked up now, whatever was known */
    options?: { isBeforeDelete?: boolean },
  ): Promise<void>;
  /** Objects whose records are deleted, or lose a lookup, with a record of this object. First the ones that are deleted. */
  getChildObjects(sobject: string): Promise<string[]>;
  /** Objects with a lookup that cannot be queried, so not everything is known about their records */
  unchecked: ReadonlySet<string>;
  /** Requests sent so far */
  getRequestCount(): number;
  /** About how many requests looking right before each delete of these numbers of records will take */
  estimateBeforeDelete(counts: ReadonlyMap<string, number>, batchSize: number): Promise<number>;
}

const getRelationshipKey = ({ childSObject, field }: ChildRelationship) => `${childSObject}.${field}`;

function inGroups<Item>(items: Item[], size: number): Item[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}

/** Nothing can point at a created record before the first request was sent. The start of time when that is not known. */
async function getFirstWrite(ledger: Ledger): Promise<string> {
  const batches = [...(await ledger.listBatches('settled')), ...(await ledger.listBatches('sent'))].filter(
    ({ purpose }) => purpose !== 'undo',
  );
  const sentAt = batches.map(({ sentAtServerMs }) => sentAtServerMs).filter((serverMs) => serverMs !== undefined);
  if (!batches.length || sentAt.length < batches.length) {
    return new Date(0).toISOString();
  }
  return toServerIso(
    addMs(
      sentAt.reduce((earliest, serverMs) => (serverMs < earliest ? serverMs : earliest)),
      -CLOCK_MARGIN_MS,
    ),
  );
}

/**
 * Finds what somebody else, or another migration, attached to the records undo is about to delete: Salesforce deletes
 * or empties that without a word.
 *
 * An object can have more than sixty child relationships, and one query per relationship for every 200 records would
 * take thousands of requests. A record that points at one the run created was saved after the run began, so to show what
 * undo would do each child object is asked, with one query, for the records saved since then. Mostly there are none or
 * a few, and only the parents those point at are looked up.
 *
 * Right before each page of deletes nothing that was known is relied on: all relationships whose records would be
 * deleted are looked up for exactly the records of the page, twenty in one query. Where only a lookup can be lost, an
 * object in which nothing was saved is left out, which is asked again once a minute.
 */
export async function createOthersCheck(context: EngineContext, order: string[], ownIds: ReadonlySet<string>): Promise<OthersCheck> {
  const { target, ledger, signal } = context;
  const since = await getFirstWrite(ledger);
  const migrated = new Set(order);
  const unchecked = new Set<string>();
  /** One lookup that cannot be queried says nothing about the others of its object */
  const uncheckedRelationships = new Set<string>();
  const probes = new Map<string, { at: Moment; hasRecent: boolean }>();
  /** Child object -> its records saved since the run began. Null when there are too many, or they could not be read. */
  const recentRecords = new Map<string, { at: Moment; fields: Set<string>; records: SfRecord[] | null }>();
  let relationshipsPerQuery = RELATIONSHIPS_PER_QUERY;
  /** Relationships that cannot be part of a combined query */
  const queriedAlone = new Set<string>();
  const filters = new Map<string, string>();
  let queryable: Promise<Map<string, boolean>> | undefined;
  let lookupFields: Promise<Map<string, Set<string>>> | undefined;
  let requestCount = 0;

  function runQuery(soql: string, onPage: (records: SfRecord[]) => void): Promise<void> {
    requestCount++;
    return target.queryPages(soql, async (records) => onPage(records), { signal });
  }

  async function readQueryable() {
    requestCount++;
    // Not every client says whether an object can be queried, and only a clear no counts
    return new Map((await target.describeGlobal()).map(({ name, queryable: canQuery }) => [name, canQuery !== false]));
  }

  /** Relationships whose records matter when a record of this object is deleted, whether or not they can be queried */
  const isRelevant = ({ childSObject, field, cascadeDelete, deprecatedAndHidden }: ChildRelationship) =>
    !!childSObject &&
    !!field &&
    !deprecatedAndHidden &&
    (cascadeDelete || migrated.has(childSObject) || childSObject.endsWith('__c') || COMMON_OBJECTS.has(childSObject)) &&
    !SYSTEM_CHILDREN.test(childSObject) &&
    !SYSTEM_OBJECTS.has(childSObject);

  const isChecked = (relationship: ChildRelationship) => !uncheckedRelationships.has(getRelationshipKey(relationship));

  async function getRelationships(sobject: string): Promise<ChildRelationship[]> {
    const describe = await getDescribe(context, 'target', sobject);
    if (!describe) {
      throw new Error(`${sobject} could not be read in the target org, so it is not known which records are safe to delete.`);
    }
    queryable ??= readQueryable();
    const canQuery = await queryable;
    const relationships = (describe.childRelationships ?? []).filter(isRelevant);
    relationships.filter(({ childSObject }) => !canQuery.get(childSObject)).forEach(({ childSObject }) => unchecked.add(childSObject));
    return relationships.filter((relationship) => !!canQuery.get(relationship.childSObject) && isChecked(relationship));
  }

  /** Every lookup from a child object to an object of the migration, so its records are read once for all of them */
  async function readLookupFields() {
    const fields = new Map<string, Set<string>>();
    for (const sobject of order) {
      const describe = await getDescribe(context, 'target', sobject);
      (describe?.childRelationships ?? [])
        .filter(isRelevant)
        .forEach(({ childSObject, field }) => fields.set(childSObject, (fields.get(childSObject) ?? new Set()).add(field)));
    }
    return fields;
  }

  async function getFilter(sobject: string): Promise<string> {
    const automatic = AUTOMATIC_CHILDREN[sobject];
    if (automatic && !filters.has(sobject)) {
      const describe = await getDescribe(context, 'target', sobject);
      filters.set(sobject, describe?.fields.some(({ name }) => name === automatic.field) ? automatic.where : '');
    }
    return filters.get(sobject) ?? '';
  }

  async function hasRecent(sobject: string): Promise<boolean> {
    const known = probes.get(sobject);
    if (known && (known.hasRecent || getElapsedMs(known.at) < PROBE_VALID_MS)) {
      return known.hasRecent;
    }
    const at = now(context);
    let found = false;
    try {
      await runQuery(`SELECT Id FROM ${sobject} WHERE SystemModstamp >= ${since} LIMIT 1`, (records) => {
        found ||= records.length > 0;
      });
    } catch {
      // It only saves requests. The query it would have saved says what is wrong.
      found = true;
    }
    probes.set(sobject, { at, hasRecent: found });
    return found;
  }

  /** The records of a child object that could point at a created one, whatever they point at. Null when that is not known. */
  async function readRecent(sobject: string, field: string): Promise<SfRecord[] | null> {
    const known = recentRecords.get(sobject);
    if (known && (!known.records || getElapsedMs(known.at) < PROBE_VALID_MS)) {
      return known.fields.has(field) ? known.records : null;
    }
    lookupFields ??= readLookupFields();
    const fields = new Set([...((await lookupFields).get(sobject) ?? []), field]);
    const at = now(context);
    const found: SfRecord[] = [];
    let isComplete = true;
    try {
      await runQuery(
        `SELECT Id, ${Array.from(fields).join(', ')} FROM ${sobject} WHERE SystemModstamp >= ${since} LIMIT ${MAX_RECENT_RECORDS}`,
        (records) => found.push(...records),
      );
    } catch {
      // The query for the parents says what is wrong
      isComplete = false;
    }
    const records = isComplete && found.length < MAX_RECENT_RECORDS ? found : null;
    recentRecords.set(sobject, { at, fields, records });
    return records;
  }

  async function runInParallel(names: Iterable<string>, work: (name: string) => Promise<void>) {
    for (const group of inGroups(Array.from(new Set(names)), PARALLEL_PROBES)) {
      checkpoint(context);
      await Promise.all(group.map(work));
    }
  }

  /** One relationship, for any number of parents */
  async function findAlone(relationship: ChildRelationship, parentIds: string[], onFound: (others: OtherRecord[]) => void): Promise<void> {
    const { childSObject, field, cascadeDelete } = relationship;
    const filter = await getFilter(childSObject);
    for (const group of inGroups(parentIds, PARENTS_PER_QUERY)) {
      checkpoint(context);
      if (!isChecked(relationship)) {
        return;
      }
      try {
        await runQuery(
          `SELECT Id, ${field} FROM ${childSObject} WHERE ${field} IN (${quoteIds(group)})${filter ? ` AND ${filter}` : ''}`,
          (records) =>
            onFound(
              records
                .filter(({ Id }) => !ownIds.has(to15(Id)))
                .map((record) => ({ sobject: childSObject, id: record.Id, field, parentId: record[field], isDeleted: cascadeDelete })),
            ),
        );
      } catch (ex) {
        if (!isNotQueryable(ex)) {
          throw ex;
        }
        context.logger.info('An object could not be checked before undo', { sobject: childSObject, field });
        unchecked.add(childSObject);
        uncheckedRelationships.add(getRelationshipKey(relationship));
      }
    }
  }

  /** Up to twenty relationships of up to 200 parents, in one query where Salesforce accepts that */
  async function findTogether(
    sobject: string,
    relationships: ChildRelationship[],
    parentIds: string[],
    onFound: (others: OtherRecord[]) => void,
  ): Promise<void> {
    checkpoint(context);
    if (relationships.length < 2) {
      for (const relationship of relationships) {
        await findAlone(relationship, parentIds, onFound);
      }
      return;
    }
    const selects: string[] = [];
    for (const { childSObject, relationshipName } of relationships) {
      const filter = await getFilter(childSObject);
      selects.push(`(SELECT Id FROM ${relationshipName}${filter ? ` WHERE ${filter}` : ''})`);
    }
    const parents = new Map<string, SfRecord>();
    try {
      await runQuery(`SELECT Id, ${selects.join(', ')} FROM ${sobject} WHERE Id IN (${quoteIds(parentIds)})`, (records) =>
        records.forEach((record) => parents.set(to15(record.Id), record)),
      );
    } catch (ex) {
      if (!isNotQueryable(ex) && !isTooLarge(ex)) {
        throw ex;
      }
      // Halved until every part is answered. What was learned is remembered, so the next page does not go through it again.
      const middle = Math.ceil(relationships.length / 2);
      if (isTooLarge(ex)) {
        relationshipsPerQuery = Math.min(relationshipsPerQuery, middle);
      }
      for (const half of [relationships.slice(0, middle), relationships.slice(middle)]) {
        if (half.length === 1) {
          queriedAlone.add(getRelationshipKey(half[0]));
        }
        await findTogether(sobject, half, parentIds, onFound);
      }
      return;
    }
    for (const relationship of relationships) {
      const { childSObject, field, cascadeDelete, relationshipName } = relationship;
      const others: OtherRecord[] = [];
      // A parent that is not in the answer, or not with all its children, is asked about once more
      const incomplete = parentIds.filter((parentId) => {
        const children = parents.get(to15(parentId))?.[relationshipName as string];
        if (children === null) {
          return false;
        }
        if (!children || children.done !== true || !Array.isArray(children.records)) {
          return true;
        }
        (children.records as SfRecord[])
          .filter(({ Id }) => !ownIds.has(to15(Id)))
          .forEach(({ Id }) => others.push({ sobject: childSObject, id: Id, field, parentId, isDeleted: cascadeDelete }));
        return false;
      });
      if (others.length) {
        onFound(others);
      }
      await findAlone(relationship, incomplete, onFound);
    }
  }

  const canCombine = (relationship: ChildRelationship) =>
    !!relationship.relationshipName && !queriedAlone.has(getRelationshipKey(relationship));

  async function findLive(
    sobject: string,
    relationships: ChildRelationship[],
    targetIds: string[],
    onFound: (others: OtherRecord[]) => void,
  ): Promise<void> {
    for (const parentIds of inGroups(targetIds, PARENTS_PER_QUERY)) {
      // Worked out for each group, because the one before may have shown what cannot be combined
      const checked = relationships.filter(isChecked);
      for (const group of inGroups(checked.filter(canCombine), relationshipsPerQuery)) {
        await findTogether(sobject, group, parentIds, onFound);
      }
      for (const relationship of checked.filter((candidate) => !canCombine(candidate))) {
        await findAlone(relationship, parentIds, onFound);
      }
    }
  }

  const find: OthersCheck['find'] = async (sobject, targetIds, onFound, { isBeforeDelete = false } = {}) => {
    if (!targetIds.length) {
      return;
    }
    const relationships = await getRelationships(sobject);
    if (isBeforeDelete) {
      const recent = new Set<string>();
      const onlyLinked = relationships.filter(({ cascadeDelete }) => !cascadeDelete).map(({ childSObject }) => childSObject);
      await runInParallel(onlyLinked, async (name) => {
        if (await hasRecent(name)) {
          recent.add(name);
        }
      });
      const relevant = relationships.filter(({ childSObject, cascadeDelete }) => cascadeDelete || recent.has(childSObject));
      return findLive(sobject, relevant, targetIds, onFound);
    }

    const fieldsByObject = new Map(relationships.map(({ childSObject, field }) => [childSObject, field]));
    await runInParallel(fieldsByObject.keys(), async (name) => {
      await readRecent(name, fieldsByObject.get(name) as string);
    });
    const wanted = new Set(targetIds.map(to15));
    const toSearch: ChildRelationship[] = [];
    for (const relationship of relationships) {
      const { childSObject, field } = relationship;
      const records = await readRecent(childSObject, field);
      if (!records) {
        toSearch.push(relationship);
        continue;
      }
      // Looked up once more, because only the query for the parents leaves out what Salesforce created itself
      const parentIds = records
        .filter((record) => record[field] && !ownIds.has(to15(record.Id)) && wanted.has(to15(record[field])))
        .map((record) => record[field] as string);
      await findAlone(relationship, Array.from(new Set(parentIds)), onFound);
    }
    await findLive(sobject, toSearch, targetIds, onFound);
  };

  async function getChildObjects(sobject: string): Promise<string[]> {
    const relationships = await getRelationships(sobject);
    const deleted = relationships.filter(({ cascadeDelete }) => cascadeDelete);
    return Array.from(new Set([...deleted, ...relationships].map(({ childSObject }) => childSObject)));
  }

  async function estimateBeforeDelete(counts: ReadonlyMap<string, number>, batchSize: number): Promise<number> {
    let requests = 0;
    for (const [sobject, count] of counts) {
      if (!count) {
        continue;
      }
      const relevant = (await getRelationships(sobject)).filter(({ childSObject, cascadeDelete }) => {
        const known = recentRecords.get(childSObject);
        return cascadeDelete || !known?.records || known.records.length > 0;
      });
      const combined = relevant.filter(canCombine).length;
      const perPage = Math.ceil(combined / relationshipsPerQuery) + relevant.length - combined;
      requests += Math.ceil(count / batchSize) * perPage;
    }
    return requests;
  }

  return { find, getChildObjects, unchecked, getRequestCount: () => requestCount, estimateBeforeDelete };
}
