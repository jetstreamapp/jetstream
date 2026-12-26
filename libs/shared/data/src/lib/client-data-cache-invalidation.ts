import { SalesforceOrgUi } from '@jetstream/types';
import { removeCacheItemsForOrg } from './client-data-cache';

/** Matches describe global and describe sObject (captures the object name), REST and Tooling. */
const DESCRIBE_CACHE_KEY = /^get\|\/api\/describe(?:\/([^/|]+))?(?:\||$)/i;
/**
 * Matches queries for details about objects and fields that describes do not include, e.g. the external id fields and
 * page layouts that are shown next to describe results.
 *
 * Spaces and punctuation are removed from the query in the cache key, but only after it was serialized to JSON. Line
 * breaks and tabs are escaped by then, so they leave a letter behind: `FROM CustomField\n WHERE` is `FROMCustomFieldnWHERE`.
 */
const OBJECT_METADATA_QUERY_CACHE_KEY =
  /^post\|\/api\/query\|.*FROM[nrt]*(?:AssignmentRule|CustomField|EntityDefinition|EntityParticle|FieldDefinition|Layout|RecordType)[nrt]*(?:WHERE|ORDER[nrt]*BY|LIMIT|$)/i;
const METADATA_DESCRIBE_CACHE_KEY = /^get\|\/api\/metadata\/describe(?:\||$)/i;
const LIST_METADATA_CACHE_KEY = /^post\|\/api\/metadata\/list(?:\||$)/i;
/** Includes the additional pages of a query, their locators are only valid for the query they came from */
const QUERY_CACHE_KEY = /^(?:post\|\/api\/query|get\|\/api\/query-more)(?:\||$)/i;

/** Custom fields on these objects also appear on other objects: activity fields are shared, contact fields are on person accounts */
const SOBJECTS_SHARING_FIELDS: Record<string, string[]> = {
  activity: ['task', 'event'],
  task: ['event'],
  event: ['task'],
  contact: ['account'],
};

/** Their picklists contain every object and field in the org, which the permission manager uses to know what it can show */
const SOBJECTS_LISTING_ALL_FIELDS = ['fieldpermissions', 'objectpermissions'];

const describeCacheVersions = new Map<string, number>();

/**
 * Changes every time describes are invalidated for the org.
 *
 * Pages that keep describe results in state that outlives the page read this before they load, and load again
 * if it is different the next time they are shown.
 */
export function getDescribeCacheVersion(org: SalesforceOrgUi): number {
  return describeCacheVersions.get(org.uniqueId) ?? 0;
}

/**
 * Drop cached describes, along with cached queries for object metadata, when the org's objects, fields or permissions changed.
 *
 * With `sobjects`, only describes affected by a change to those objects are dropped, otherwise every describe for the org is.
 * Await this before showing the result of a write so that a later read is not served the old copy. It never throws.
 */
export async function invalidateDescribeCache(org: SalesforceOrgUi, { sobjects }: { sobjects?: string[] } = {}): Promise<void> {
  const affectedSobjects = sobjects && getAffectedSobjects(sobjects);
  await removeCacheItemsForOrg(org, (cacheKey) => {
    const match = DESCRIBE_CACHE_KEY.exec(cacheKey);
    if (!match) {
      return OBJECT_METADATA_QUERY_CACHE_KEY.test(cacheKey);
    }
    const sobject = match[1];
    return !sobject || !affectedSobjects || affectedSobjects.has(sobject.toLowerCase());
  });
  // Changed last, so a page that loads while entries are still being removed is treated as out of date
  incrementDescribeCacheVersion(org);
}

function incrementDescribeCacheVersion(org: SalesforceOrgUi) {
  describeCacheVersions.set(org.uniqueId, getDescribeCacheVersion(org) + 1);
}

/**
 * Call after a cached describe was replaced with a newer one, to drop what is known to be out of date because of it.
 *
 * This includes the describes that list every object and field in the org. Salesforce does not change their
 * `Last-Modified` when an object or field is created, so checking them for changes does not find any.
 */
export async function invalidateAfterDescribeReplaced(org: SalesforceOrgUi, replacedSobject?: string): Promise<void> {
  await removeCacheItemsForOrg(org, (cacheKey) => {
    const sobject = DESCRIBE_CACHE_KEY.exec(cacheKey)?.[1]?.toLowerCase();
    return sobject
      ? sobject !== replacedSobject?.toLowerCase() && SOBJECTS_LISTING_ALL_FIELDS.includes(sobject)
      : OBJECT_METADATA_QUERY_CACHE_KEY.test(cacheKey);
  });
  incrementDescribeCacheVersion(org);
}

function getAffectedSobjects(sobjects: string[]): Set<string> {
  const names = sobjects.map((sobject) => sobject.toLowerCase());
  return new Set([...names, ...names.flatMap((name) => SOBJECTS_SHARING_FIELDS[name] ?? []), ...SOBJECTS_LISTING_ALL_FIELDS]);
}

/** Drop the cached list of metadata types */
export async function invalidateMetadataDescribeCache(org: SalesforceOrgUi): Promise<void> {
  await removeCacheItemsForOrg(org, (cacheKey) => METADATA_DESCRIBE_CACHE_KEY.test(cacheKey));
}

/** Drop the cached lists of components for every metadata type */
export async function invalidateListMetadataCache(org: SalesforceOrgUi): Promise<void> {
  await removeCacheItemsForOrg(org, (cacheKey) => LIST_METADATA_CACHE_KEY.test(cacheKey));
}

/** Drop every cached SOQL query result */
export async function invalidateQueryCache(org: SalesforceOrgUi): Promise<void> {
  await removeCacheItemsForOrg(org, (cacheKey) => QUERY_CACHE_KEY.test(cacheKey));
}
