import { logger } from '@jetstream/shared/client-logger';
import { describeSObject } from '@jetstream/shared/data';
import type { DescribeGlobalSObjectResult, Maybe, SalesforceOrgUi } from '@jetstream/types';

/**
 * Objects that accept an `ObjectPermissions` record but do not support View All Records / Modify All
 * Records. Salesforce does not reject these - it accepts the DML, reports success, and silently drops
 * the value, so the checkbox appears to save and then reverts on the next load. There is no describe
 * flag exposing this, so the list is maintained by hand.
 *
 * Salesforce documents ideas, price books, article types and products as unsupported; `PushTopic` and
 * `PendingOrdSumProcEvent` were confirmed against a live org.
 *
 * @see https://help.salesforce.com/s/articleView?id=platform.users_profiles_view_all_mod_all.htm&type=5
 */
export const OBJECTS_WITHOUT_VIEW_ALL_MODIFY_ALL = new Set(['Idea', 'PendingOrdSumProcEvent', 'Pricebook2', 'Product2', 'PushTopic']);

export function supportsViewAllModifyAll(sobject: string): boolean {
  return !OBJECTS_WITHOUT_VIEW_ALL_MODIFY_ALL.has(sobject);
}

/** Name/CRUD heuristic for objects that can carry permissions, used when the org's allow-lists are unavailable */
export function filterPermissionsSobjects(sobject: DescribeGlobalSObjectResult | null) {
  if (!sobject) {
    return false;
  }
  if (sobject.name.endsWith('History') || sobject.name.endsWith('Tag') || sobject.name.endsWith('Share')) {
    return false;
  }
  return sobject.createable || sobject.updateable || sobject.name.endsWith('__e');
}

/**
 * The objects that can have permissions assigned, split by what each one actually supports.
 *
 * Salesforce models object CRUD and field-level security as two independent allow-lists. Neither is a
 * subset of the other: `PricebookEntry`, `Task`, `Event`, `OpportunityLineItem`, `OrderItem` and `User`
 * accept `FieldPermissions` but have no `ObjectPermissions` record, because their record-level access
 * rolls up to a parent object.
 */
export interface PermissionableSobjects {
  /** Objects that accept an `ObjectPermissions` record, so object-level CRUD can be granted. */
  objectPermissions: Set<string>;
  /** Every permissionable object - object CRUD, field-level security, or both. */
  all: Set<string>;
}

/**
 * Reads the active values of a restricted picklist that Salesforce uses as a permissions allow-list.
 * Returns `null` when the describe fails or the picklist is empty, which callers treat as "unknown"
 * rather than "nothing is allowed".
 *
 * @param options.skipCache Read the describe fresh, for callers that cannot tolerate a list that predates a new field
 */
export async function getPermissionAllowList(
  org: SalesforceOrgUi,
  sobject: string,
  fieldName: string,
  { skipCache = false }: { skipCache?: boolean } = {},
): Promise<string[] | null> {
  try {
    const { data } = await describeSObject(org, sobject, false, skipCache);
    const picklistValues = data.fields.find(({ name }) => name === fieldName)?.picklistValues;
    if (!picklistValues?.length) {
      logger.warn(`[PERMISSIONS] ${sobject}.${fieldName} returned no picklist values`);
      return null;
    }
    // `active` is omitted on some describe responses - only drop values explicitly marked inactive
    return picklistValues.filter(({ active }) => active !== false).map(({ value }) => value);
  } catch (ex) {
    logger.warn(`[PERMISSIONS] Unable to describe ${sobject}`, ex);
    return null;
  }
}

/**
 * Reads the org's allow-lists of objects that can have permissions assigned.
 *
 * `ObjectPermissions.SobjectType` covers object CRUD and omits anything with no independent access -
 * setup/metadata objects (ApexClass, Profile, RecordType) and children whose access rolls up to a parent
 * (PricebookEntry, OpportunityLineItem, Task). Saving object permissions against those fails with
 * `INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST`.
 *
 * Many of those children still support field-level security, so `FieldPermissions.SobjectType` is unioned
 * in. It is the same list Salesforce's own permission set UI shows, which includes objects that expose no
 * settable field (PricebookEntry, CampaignMember, User, ...). Those are kept deliberately: tab visibility
 * may still apply, and it leaves room for per-object settings we add later. `FieldPermissions.Field` would
 * be the narrower "has at least one settable field" signal, but filtering on it would hide those objects
 * entirely and diverge from Salesforce.
 *
 * Returns `null` when neither allow-list can be determined, which signals callers to fall back to the
 * name/CRUD heuristic rather than showing an empty object list.
 */
export async function getPermissionableSobjects(org: SalesforceOrgUi): Promise<PermissionableSobjects | null> {
  const [objectPermissionValues, fieldPermissionValues] = await Promise.all([
    getPermissionAllowList(org, 'ObjectPermissions', 'SobjectType'),
    getPermissionAllowList(org, 'FieldPermissions', 'SobjectType'),
  ]);

  const objectPermissions = new Set(objectPermissionValues || []);
  const all = new Set([...objectPermissions, ...(fieldPermissionValues || [])]);

  if (!all.size) {
    logger.warn('[PERMISSIONS] No permissionable objects could be determined, falling back to heuristic filter');
    return null;
  }
  return { objectPermissions, all };
}

/**
 * Object list filter for permission pickers. Prefers the org's allow-lists and falls back to the
 * name/CRUD heuristic when they are unavailable.
 *
 * @param scope `object-permissions` limits the list to objects with object CRUD; `all` also includes
 *   objects that only support field-level security.
 */
export function getPermissionsSobjectFilter(
  permissionableSobjects: Maybe<PermissionableSobjects>,
  scope: 'all' | 'object-permissions' = 'all',
) {
  const allowed = scope === 'object-permissions' ? permissionableSobjects?.objectPermissions : permissionableSobjects?.all;
  // An empty object permissions list means its describe failed, not that nothing is allowed
  if (!allowed?.size) {
    return filterPermissionsSobjects;
  }
  return (sobject: DescribeGlobalSObjectResult | null) => !!sobject && allowed.has(sobject.name);
}

/**
 * True when the object accepts `ObjectPermissions`. An unknown allow-list (describe failed) counts as
 * supported, so a failed describe never turns a real object permission into a false "not applicable".
 */
export function supportsObjectPermissions(permissionableSobjects: Maybe<PermissionableSobjects>, sobject: string): boolean {
  return !permissionableSobjects?.objectPermissions.size || permissionableSobjects.objectPermissions.has(sobject);
}
