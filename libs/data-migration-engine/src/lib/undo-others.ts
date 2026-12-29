import type { ChildRelationship } from '@jetstream/types';
import { checkpoint, type EngineContext, getDescribe } from './context';
import { quoteIds, to15 } from './soql';
import type { SfRecord } from './types';

const PARENTS_PER_QUERY = 200;
/** How long the answer that nothing changed in an object is trusted, when at most a lookup is lost */
const PROBE_VALID_MS = 60 * 1000;
const PARALLEL_PROBES = 5;
const CLOCK_MARGIN_MS = 10 * 60 * 1000;
const UNKNOWN_CLOCK_MARGIN_MS = 24 * 60 * 60 * 1000;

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
  /** Objects that cannot be queried, so nothing is known about their records */
  unchecked: ReadonlySet<string>;
}

/**
 * Finds what somebody else, or another migration, attached to the records undo is about to delete: Salesforce deletes
 * or empties that without a word.
 *
 * An object can have more than sixty child relationships, and one query per relationship for every 200 records would
 * take thousands of requests. A record that points at one the run created was saved after the run began, so each child
 * object is first asked, with one query, for any record saved since then. In most of them there is none. Before each
 * page of deletes that is asked again, but once a minute at most where only a lookup can be lost.
 */
export async function createOthersCheck(context: EngineContext, order: string[], ownIds: ReadonlySet<string>): Promise<OthersCheck> {
  const { target, ledger, signal } = context;
  const { startedLoadAt = 0, clockSkewMs } = await ledger.getRun();
  const margin = clockSkewMs === undefined ? UNKNOWN_CLOCK_MARGIN_MS : CLOCK_MARGIN_MS;
  const since = new Date(Math.max(0, startedLoadAt + (clockSkewMs ?? 0) - margin)).toISOString();
  const migrated = new Set(order);
  const unchecked = new Set<string>();
  const probes = new Map<string, { at: number; hasRecent: boolean }>();
  const filters = new Map<string, string>();
  let queryable: Promise<Map<string, boolean>> | undefined;

  async function readQueryable() {
    // Not every client says whether an object can be queried, and only a clear no counts
    return new Map((await target.describeGlobal()).map(({ name, queryable: canQuery }) => [name, canQuery !== false]));
  }

  async function getRelationships(sobject: string): Promise<ChildRelationship[]> {
    const describe = await getDescribe(context, 'target', sobject);
    if (!describe) {
      throw new Error(`${sobject} could not be read in the target org, so it is not known which records are safe to delete.`);
    }
    queryable ??= readQueryable();
    const canQuery = await queryable;
    const relationships = (describe.childRelationships ?? []).filter(
      ({ childSObject, field, cascadeDelete, deprecatedAndHidden }) =>
        childSObject &&
        field &&
        !deprecatedAndHidden &&
        (cascadeDelete || migrated.has(childSObject) || childSObject.endsWith('__c') || COMMON_OBJECTS.has(childSObject)) &&
        !SYSTEM_CHILDREN.test(childSObject) &&
        !SYSTEM_OBJECTS.has(childSObject),
    );
    relationships.filter(({ childSObject }) => !canQuery.get(childSObject)).forEach(({ childSObject }) => unchecked.add(childSObject));
    return relationships.filter(({ childSObject }) => !unchecked.has(childSObject));
  }

  async function getFilter(sobject: string): Promise<string> {
    const automatic = AUTOMATIC_CHILDREN[sobject];
    if (automatic && !filters.has(sobject)) {
      const describe = await getDescribe(context, 'target', sobject);
      filters.set(sobject, describe?.fields.some(({ name }) => name === automatic.field) ? ` AND ${automatic.where}` : '');
    }
    return filters.get(sobject) ?? '';
  }

  async function hasRecent(sobject: string, maxAgeMs: number): Promise<boolean> {
    const known = probes.get(sobject);
    if (known && (known.hasRecent || Date.now() - known.at < maxAgeMs)) {
      return known.hasRecent;
    }
    const at = Date.now();
    let found = false;
    try {
      await target.queryPages(
        `SELECT Id FROM ${sobject} WHERE SystemModstamp >= ${since} LIMIT 1`,
        async (records) => {
          found ||= records.length > 0;
        },
        { signal },
      );
    } catch {
      // It only saves requests. The query it would have saved says what is wrong.
      found = true;
    }
    probes.set(sobject, { at, hasRecent: found });
    return found;
  }

  /** The objects in which any record was saved since the run began */
  async function findRecent(relationships: ChildRelationship[], isBeforeDelete: boolean): Promise<Set<string>> {
    const cascading = new Set(relationships.filter(({ cascadeDelete }) => cascadeDelete).map(({ childSObject }) => childSObject));
    const names = Array.from(new Set(relationships.map(({ childSObject }) => childSObject)));
    const recent = new Set<string>();
    for (let i = 0; i < names.length; i += PARALLEL_PROBES) {
      checkpoint(context);
      await Promise.all(
        names.slice(i, i + PARALLEL_PROBES).map(async (name) => {
          if (await hasRecent(name, isBeforeDelete && cascading.has(name) ? 0 : PROBE_VALID_MS)) {
            recent.add(name);
          }
        }),
      );
    }
    return recent;
  }

  const find: OthersCheck['find'] = async (sobject, targetIds, onFound, { isBeforeDelete = false } = {}) => {
    if (!targetIds.length) {
      return;
    }
    const relationships = await getRelationships(sobject);
    const recent = await findRecent(relationships, isBeforeDelete);
    for (const { childSObject, field, cascadeDelete } of relationships) {
      checkpoint(context);
      if (unchecked.has(childSObject) || !recent.has(childSObject)) {
        continue;
      }
      const filter = await getFilter(childSObject);
      for (let i = 0; i < targetIds.length; i += PARENTS_PER_QUERY) {
        checkpoint(context);
        const parentIds = quoteIds(targetIds.slice(i, i + PARENTS_PER_QUERY));
        try {
          await target.queryPages(
            `SELECT Id, ${field} FROM ${childSObject} WHERE ${field} IN (${parentIds})${filter}`,
            async (records: SfRecord[]) =>
              onFound(
                records
                  .filter(({ Id }) => !ownIds.has(to15(Id)))
                  .map((record) => ({ sobject: childSObject, id: record.Id, field, parentId: record[field], isDeleted: cascadeDelete })),
              ),
            { signal },
          );
        } catch (ex) {
          if (!isNotQueryable(ex)) {
            throw ex;
          }
          context.logger.info('An object could not be checked before undo', { sobject: childSObject, field });
          unchecked.add(childSObject);
          break;
        }
      }
    }
  };

  return { find, unchecked };
}
