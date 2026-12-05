import type { DescribeSObjectResult } from '@jetstream/types';
import { getUnsupportedReason } from './plan';
import { cleanWhere } from './soql';
import type { MatchKey, OrgClient, ScopeNode } from './types';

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

/** The parents (lookups from this object) and children (objects that look up to it) that can be added to the scope */
export function getRelatedOptions(describe: DescribeSObjectResult): { parents: RelatedOption[]; children: RelatedOption[] } {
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
          unsupportedReason: getUnsupportedReason(sobject),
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
      unsupportedReason: getUnsupportedReason(childSObject),
    }))
    .sort(
      (optionA, optionB) =>
        Number(!!optionA.unsupportedReason) - Number(!!optionB.unsupportedReason) || optionA.label.localeCompare(optionB.label),
    );
  return { parents, children };
}

export function getScopeNodeId(parentId: string, kind: 'parent' | 'child', sobject: string, field: string) {
  return `${parentId}>${kind}:${sobject}.${field}`;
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
    const where = cleanWhere(via.where);
    const count = await source.count(`SELECT COUNT() FROM ${node.sobject}${where ? ` WHERE ${where}` : ''}`);
    return via.limit ? Math.min(count, via.limit) : count;
  }
  if (via.kind === 'child' && parent?.via.kind === 'root' && !parent.via.ids?.length && !parent.via.limit && !via.limitPerParent) {
    const parentWhere = cleanWhere(parent.via.where);
    const childWhere = cleanWhere(via.where);
    try {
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

/** Fields that can be part of a match key: present and filterable in both orgs, most identifying first */
export function getMatchFieldOptions(sourceDescribe: DescribeSObjectResult, targetDescribe: DescribeSObjectResult) {
  const targetFields = new Set(targetDescribe.fields.filter(({ filterable }) => filterable).map(({ name }) => name));
  const rank = ({ externalId, nameField, unique, idLookup }: DescribeSObjectResult['fields'][number]) =>
    externalId ? 0 : nameField ? 1 : unique || idLookup ? 2 : 3;
  return sourceDescribe.fields
    .filter(
      (field) =>
        field.name !== 'Id' && field.filterable && targetFields.has(field.name) && TEXT_MATCH_TYPES.has(field.type) && !field.calculated,
    )
    .sort((fieldA, fieldB) => rank(fieldA) - rank(fieldB) || fieldA.label.localeCompare(fieldB.label))
    .map((field) => ({ name: field.name, label: field.label, type: field.type, identifying: rank(field) < 3 }));
}

export function describeMatchKey(matchKey: MatchKey): string {
  if (matchKey.kind === 'sameId') {
    return 'Same record Id';
  }
  if (matchKey.kind === 'previousRun') {
    return 'Records migrated before';
  }
  return matchKey.fields.join(' + ');
}
