import type { DescribeSObjectResult } from '@jetstream/types';
import { getSourceFilter } from './handlers';
import { CONTACT_MASKS, getUnsupportedReason } from './plan';
import { cleanWhere } from './soql';
import type { OrgClient, ScopeNode } from './types';

export interface RelatedOption {
  kind: 'parent' | 'child';
  sobject: string;
  /** parent: the lookup on the current object. child: the lookup on the child object. */
  field: string;
  label: string;
  /** Set when the object cannot be migrated, so it can be shown disabled with the reason */
  unsupportedReason: string | null;
}

/** Objects that are matched to existing records rather than brought along */
const MATCH_ONLY_PARENTS = new Set(['User', 'Group', 'RecordType', 'Profile', 'UserRole', 'Organization', 'BusinessHours']);

/** Listed before the many system objects that also look up to a standard object */
const COMMON_OBJECTS = new Set([
  'Account',
  'AccountContactRelation',
  'Asset',
  'Campaign',
  'CampaignMember',
  'Case',
  'CaseComment',
  'Contact',
  'Contract',
  'Event',
  'Lead',
  'Opportunity',
  'OpportunityContactRole',
  'OpportunityLineItem',
  'Order',
  'OrderItem',
  'PricebookEntry',
  'Product2',
  'Quote',
  'QuoteLineItem',
  'Task',
]);

/** Objects people usually migrate, listed before the many that Salesforce uses internally */
export function isCommonObject(sobject: string) {
  return sobject.endsWith('__c') || COMMON_OBJECTS.has(sobject);
}

/** The parents (lookups from this object) and children (objects that look up to it) that can be added to the scope */
export function getRelatedOptions(
  describe: DescribeSObjectResult,
  /** Why an object cannot be written to the target org, when that is known */
  getTargetReason: (sobject: string) => string | null = () => null,
): { parents: RelatedOption[]; children: RelatedOption[] } {
  const getReason = (sobject: string) => getUnsupportedReason(sobject) ?? getTargetReason(sobject);
  const parents: RelatedOption[] = describe.fields
    .filter(({ type, referenceTo }) => type === 'reference' && referenceTo?.length)
    .flatMap(({ name, label, referenceTo }) =>
      (referenceTo ?? [])
        .filter((sobject) => !MATCH_ONLY_PARENTS.has(sobject))
        .map((sobject): RelatedOption => ({
          kind: 'parent',
          sobject,
          field: name,
          label: `${label} (${sobject})`,
          unsupportedReason: getReason(sobject),
        })),
    )
    .sort((optionA, optionB) => optionA.label.localeCompare(optionB.label));
  const children: RelatedOption[] = describe.childRelationships
    .filter(({ deprecatedAndHidden, field }) => !deprecatedAndHidden && field)
    .map(({ childSObject, field }): RelatedOption => ({
      kind: 'child',
      sobject: childSObject,
      field,
      label: `${childSObject} (via ${field})`,
      unsupportedReason: getReason(childSObject),
    }))
    .sort(
      (optionA, optionB) =>
        Number(!!optionA.unsupportedReason) - Number(!!optionB.unsupportedReason) ||
        Number(isCommonObject(optionB.sobject)) - Number(isCommonObject(optionA.sobject)) ||
        optionA.label.localeCompare(optionB.label),
    );
  return { parents, children };
}

export function getScopeNodeId(parentId: string, kind: 'parent' | 'child', sobject: string, field: string) {
  return `${parentId}>${kind}:${sobject}.${field}`;
}

/** The user's filter together with the condition the object itself imposes, as the records are read */
async function getNodeFilter(source: OrgClient, sobject: string, where: string | undefined) {
  return [getSourceFilter(sobject, await source.describe(sobject))?.where, cleanWhere(where)]
    .filter(Boolean)
    .map((condition) => `(${condition})`)
    .join(' AND ');
}

/**
 * Counts the records a scope node will bring in without reading them. Only possible when the node is a root or
 * hangs directly off a root that is defined by a filter; anything deeper is counted while the records are read.
 */
export async function countScopeNode(source: OrgClient, node: ScopeNode, parent: ScopeNode | null): Promise<number | null> {
  const { via } = node;
  if (via.kind === 'root') {
    if (via.ids?.length) {
      return via.ids.length;
    }
    const where = await getNodeFilter(source, node.sobject, via.where);
    const count = await source.count(`SELECT COUNT() FROM ${node.sobject}${where ? ` WHERE ${where}` : ''}`);
    return via.limit ? Math.min(count, via.limit) : count;
  }
  if (via.kind === 'child' && parent?.via.kind === 'root' && !parent.via.ids?.length && !parent.via.limit && !via.limitPerParent) {
    try {
      const parentWhere = await getNodeFilter(source, parent.sobject, parent.via.where);
      const childWhere = await getNodeFilter(source, node.sobject, via.where);
      return await source.count(
        `SELECT COUNT() FROM ${node.sobject} WHERE ${via.field} IN (SELECT Id FROM ${parent.sobject}${parentWhere ? ` WHERE ${parentWhere}` : ''})${childWhere ? ` AND (${childWhere})` : ''}`,
      );
    } catch {
      return null;
    }
  }
  return null;
}

const TEXT_MATCH_TYPES = new Set(['string', 'email', 'url', 'phone', 'picklist', 'int', 'double', 'long', 'reference']);

/**
 * Fields that can be part of a match key: present and filterable in both orgs, most identifying first. A field that is
 * not written (an auto-number name) is compared on its source value, which says nothing for a lookup. A masked field
 * is left out: its replacement does not occur in the target.
 */
export function getMatchFieldOptions(
  sourceDescribe: DescribeSObjectResult,
  targetDescribe: DescribeSObjectResult,
  { maskContactDetails = false }: { maskContactDetails?: boolean } = {},
) {
  const targetFields = new Set(
    targetDescribe.fields
      .filter(({ filterable, createable, updateable, type }) => filterable && (createable || updateable || type !== 'reference'))
      .map(({ name }) => name),
  );
  // `idLookup` is no guarantee: it is also set for the email of a contact and the name of a custom object
  const uniqueInTarget = new Set(targetDescribe.fields.filter(({ unique }) => unique).map(({ name }) => name));
  const rank = ({ externalId, nameField, unique, idLookup }: DescribeSObjectResult['fields'][number]) =>
    externalId ? 0 : nameField ? 1 : unique || idLookup ? 2 : 3;
  return sourceDescribe.fields
    .filter(
      (field) =>
        field.name !== 'Id' &&
        field.filterable &&
        targetFields.has(field.name) &&
        TEXT_MATCH_TYPES.has(field.type) &&
        !field.calculated &&
        !(maskContactDetails && CONTACT_MASKS[field.type]),
    )
    .sort((fieldA, fieldB) => rank(fieldA) - rank(fieldB) || fieldA.label.localeCompare(fieldB.label))
    .map((field) => ({
      name: field.name,
      label: field.label,
      type: field.type,
      identifying: rank(field) < 3,
      /** The target allows each value once */
      unique: uniqueInTarget.has(field.name),
    }));
}
