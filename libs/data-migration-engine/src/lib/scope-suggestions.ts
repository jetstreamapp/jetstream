import type { DescribeSObjectResult } from '@jetstream/types';
import { canCreate } from './modes';
import type { DescribeMap } from './plan';
import { isFieldExcluded, isRequired } from './plan';
import { flattenScope, getObjectSettings } from './recipe';
import type { RelatedOption } from './scope';
import { getRelatedOptions, getScopeNodeId } from './scope';
import type { MigrationRecipe, ScopeNode } from './types';

/** Together with the custom children these fill about two rows, everything else is in the pickers */
const MAX_COMMON_CHILDREN = 5;
const MAX_CUSTOM_CHILDREN = 3;

/** The children people usually copy with an object, as `Object.lookup`, the most common ones first */
const COMMON_CHILDREN: Record<string, string[]> = {
  Account: ['Contact.AccountId', 'Opportunity.AccountId', 'Case.AccountId', 'Contract.AccountId', 'Order.AccountId', 'Asset.AccountId'],
  Asset: ['Case.AssetId'],
  Campaign: ['CampaignMember.CampaignId', 'Opportunity.CampaignId'],
  Case: ['CaseComment.ParentId', 'Task.WhatId', 'Event.WhatId'],
  Contact: ['Case.ContactId', 'OpportunityContactRole.ContactId', 'CampaignMember.ContactId', 'Task.WhoId', 'Event.WhoId'],
  Contract: ['Order.ContractId'],
  Lead: ['CampaignMember.LeadId', 'Task.WhoId', 'Event.WhoId'],
  Opportunity: [
    'OpportunityLineItem.OpportunityId',
    'OpportunityContactRole.OpportunityId',
    'Quote.OpportunityId',
    'Task.WhatId',
    'Event.WhatId',
  ],
  Order: ['OrderItem.OrderId'],
  Pricebook2: ['PricebookEntry.Pricebook2Id'],
  Product2: ['PricebookEntry.Product2Id', 'Asset.Product2Id'],
  Quote: ['QuoteLineItem.QuoteId'],
};

/**
 * Required parents the target org normally has its own of. A copy would be a second product, or an ordinary price book
 * next to the standard one, so these are only added when the user asks for it.
 */
const FOUND_IN_TARGET = new Set(['Pricebook2', 'PricebookEntry', 'Product2']);

/** Lookups of which one has to have a value, although none is required by itself */
const ONE_OF_LOOKUPS: Record<string, string[]> = { CampaignMember: ['LeadId', 'ContactId'] };

export interface ScopeSuggestion extends RelatedOption {
  /** The id its node has in the scope */
  id: string;
  /** The target rejects a new record without this parent */
  isRequired: boolean;
  isSelected: boolean;
  /** The object is also selected another way, so its records can overlap */
  isElsewhere: boolean;
}

export interface SuggestionFacts extends Pick<MigrationRecipe, 'objects' | 'references'> {
  sourceDescribes: DescribeMap;
  targetDescribes: DescribeMap;
  /** Ids of the required parents the user took out. The same lookup of another node is a choice of its own. */
  declined: string[];
  /** Nodes of a selection that was made before. Their parents are only offered, so opening it does not change it. */
  keptIds?: ReadonlySet<string>;
  /** Why an object cannot be written to the target org */
  getTargetReason: (sobject: string) => string | null;
}

function getParentRelation(sobject: string, field: string, parentSobject: string) {
  return `${sobject}.${field}>${parentSobject}`;
}

/** By the lookup and not by the id, which a node of a recipe can have chosen itself */
const findRelated = ({ children }: ScopeNode, { kind, sobject, field }: Pick<RelatedOption, 'kind' | 'sobject' | 'field'>) =>
  children.find((child) => child.sobject === sobject && child.via.kind === kind && child.via.field === field);

/** The target decides what is required. Until its fields are known the source is the best guess. */
function isRequiredLookup(sobject: string, fieldName: string, { objects, sourceDescribes, targetDescribes }: SuggestionFacts) {
  const settings = getObjectSettings({ objects } as MigrationRecipe, sobject);
  const targetName = settings.fieldMap[fieldName] ?? fieldName;
  // Records that are only updated have their parents already
  if (!canCreate(settings.writeMode) || targetName in settings.constants || isFieldExcluded(settings, fieldName)) {
    return false;
  }
  const targetDescribe = targetDescribes[sobject];
  const field = targetDescribe
    ? targetDescribe.fields.find(({ name }) => name === targetName)
    : sourceDescribes[sobject]?.fields.find(({ name }) => name === fieldName);
  return !!field && isRequired(field);
}

function getRequiredParents(node: ScopeNode, above: ScopeNode | null, facts: SuggestionFacts): RelatedOption[] {
  const describe = facts.sourceDescribes[node.sobject];
  if (!describe) {
    return [];
  }
  const { parents } = getRelatedOptions(describe, facts.getTargetReason);
  return parents.filter(
    ({ sobject, field, unsupportedReason }) =>
      !unsupportedReason &&
      isRequiredLookup(node.sobject, field, facts) &&
      // A lookup to one of several objects does not say which one is needed
      parents.filter((option) => option.field === field).length === 1 &&
      // The records it was reached through are its parents
      !(node.via.kind === 'child' && node.via.field === field && above?.sobject === sobject) &&
      facts.references[sobject]?.mode !== 'bringAlong',
  );
}

function getCommonChildren(describe: DescribeSObjectResult, facts: SuggestionFacts) {
  const children = getRelatedOptions(describe, facts.getTargetReason).children.filter(({ unsupportedReason }) => !unsupportedReason);
  const common = (COMMON_CHILDREN[describe.name] ?? [])
    .flatMap((name) => children.find(({ sobject, field }) => `${sobject}.${field}` === name) ?? [])
    .slice(0, MAX_COMMON_CHILDREN);
  // Records that are deleted together with their parent belong to it
  const owned = new Set(
    describe.childRelationships.filter(({ cascadeDelete }) => cascadeDelete).map(({ childSObject, field }) => `${childSObject}.${field}`),
  );
  const custom = children
    .filter(({ sobject, field }) => sobject.endsWith('__c') && field.endsWith('__c') && owned.has(`${sobject}.${field}`))
    .slice(0, MAX_CUSTOM_CHILDREN);
  return [...common, ...custom];
}

function withRequiredParents(root: ScopeNode, rootAbove: ScopeNode | null, facts: SuggestionFacts): ScopeNode {
  const visit = (node: ScopeNode, above: ScopeNode | null, relationsAbove: string[]): ScopeNode => {
    const parents = facts.keptIds?.has(node.id) ? [] : getRequiredParents(node, above, facts);
    const added = parents.flatMap(({ kind, sobject, field }): ScopeNode[] => {
      const id = getScopeNodeId(node.id, kind, sobject, field);
      const relation = getParentRelation(node.sobject, field, sobject);
      const isLeftOut =
        !!findRelated(node, { kind, sobject, field }) ||
        FOUND_IN_TARGET.has(sobject) ||
        !!facts.references[sobject] ||
        facts.declined.includes(id) ||
        relationsAbove.includes(relation);
      return isLeftOut ? [] : [{ id, sobject, via: { kind: 'parent', field }, children: [] }];
    });
    return {
      ...node,
      children: [...node.children, ...added].map((child) =>
        visit(
          child,
          node,
          child.via.kind === 'parent'
            ? [...relationsAbove, getParentRelation(node.sobject, child.via.field, child.sobject)]
            : relationsAbove,
        ),
      ),
    };
  };
  return visit(root, rootAbove, []);
}

/**
 * The selection with the required parents of every object in it, as nodes like any other. They are left out where the
 * user removed them or chose how they are matched in the target instead, and for what was selected before.
 */
export function addRequiredParents(roots: ScopeNode[], facts: SuggestionFacts): ScopeNode[] {
  return roots.map((root) => withRequiredParents(root, null, facts));
}

/**
 * The required parents that would come with a suggestion, next to what is `restored` with it from an earlier selection.
 * Null while the fields of its objects are not known in both orgs: the target decides what is required.
 */
export function getParentsAddedWith(
  above: ScopeNode,
  { id, kind, sobject, field }: ScopeSuggestion,
  facts: SuggestionFacts,
  restored: ScopeNode = { id, sobject, via: { kind, field }, children: [] },
) {
  const selected = flattenScope([restored]).map(({ node }) => node);
  if (selected.some((node) => !facts.sourceDescribes[node.sobject] || !facts.targetDescribes[node.sobject])) {
    return null;
  }
  const selectedIds = new Set(selected.map((node) => node.id));
  const added = flattenScope([withRequiredParents(restored, above, facts)]).filter(({ node }) => !selectedIds.has(node.id));
  return Array.from(new Set(added.map(({ node }) => node.sobject)));
}

/** A parent every record needs that cannot be suggested */
export interface ParentNote {
  /** The lookup, or the lookups of which one is needed */
  field: string;
  objects: string[];
  /** Why the parent cannot be copied. Null when the user has to choose which one is needed. */
  reason: string | null;
}

/** Required parents that are not covered by the selection and that no suggestion stands for, by node id */
export function getParentNotes(roots: ScopeNode[], facts: SuggestionFacts): Record<string, ParentNote[]> {
  return Object.fromEntries(
    flattenScope(roots).map(({ node }) => {
      const describe = facts.sourceDescribes[node.sobject];
      const parents = describe ? getRelatedOptions(describe, facts.getTargetReason).parents : [];
      const isCovered = (fields: string[]) =>
        (node.via.kind === 'child' && fields.includes(node.via.field)) ||
        node.children.some(({ via }) => via.kind === 'parent' && fields.includes(via.field)) ||
        parents.some(({ field, sobject }) => fields.includes(field) && facts.references[sobject]?.mode === 'bringAlong');
      const toNote = (fields: string[]): ParentNote[] => {
        const options = parents.filter(({ field }) => fields.includes(field));
        const available = options.filter(({ unsupportedReason }) => !unsupportedReason);
        if (!options.length || isCovered(fields) || (options.length === 1 && available.length === 1)) {
          return [];
        }
        return [
          {
            field: fields.join(' or '),
            objects: (available.length ? available : options).map(({ sobject }) => sobject),
            reason: available.length ? null : options[0].unsupportedReason,
          },
        ];
      };
      const requiredFields = describe?.fields.filter(
        ({ name, type }) => type === 'reference' && isRequiredLookup(node.sobject, name, facts),
      );
      const oneOf = ONE_OF_LOOKUPS[node.sobject];
      return [node.id, [...(requiredFields ?? []).flatMap(({ name }) => toNote([name])), ...(oneOf ? toNote(oneOf) : [])]];
    }),
  );
}

/**
 * Objects that are nowhere selected for their own sake, only because other records cannot be created without them. A
 * parent counts as one while that is not known, so existing records are not updated because something failed to load.
 * `facts` is null while nothing is known.
 */
export function getRequiredOnlyObjects(roots: ScopeNode[], facts: SuggestionFacts | null): string[] {
  const nodes = flattenScope(roots);
  const isRequiredOnly = ({ node, parent: above }: (typeof nodes)[number]) => {
    const { sobject, via } = node;
    if (via.kind !== 'parent' || !above) {
      return false;
    }
    if (!facts?.sourceDescribes[above.sobject] || !facts.targetDescribes[above.sobject]) {
      return true;
    }
    const aboveThat = nodes.find((item) => item.node === above)?.parent ?? null;
    return getRequiredParents(above, aboveThat, facts).some((option) => option.sobject === sobject && option.field === via.field);
  };
  return Array.from(new Set(nodes.map(({ node }) => node.sobject))).filter((sobject) =>
    nodes.every((item) => item.node.sobject !== sobject || isRequiredOnly(item)),
  );
}

/**
 * What is worth adding to each object of the selection, by node id: the parents it requires, and for a starting object
 * the children that are usually copied with it. What is selected already stays in its place.
 */
export function getScopeSuggestions(roots: ScopeNode[], facts: SuggestionFacts): Record<string, ScopeSuggestion[]> {
  const nodes = flattenScope(roots);
  const broughtAlong = Object.keys(facts.references).filter((sobject) => facts.references[sobject].mode === 'bringAlong');

  return Object.fromEntries(
    nodes.map(({ node, parent }) => {
      const getId = (option: RelatedOption) =>
        findRelated(node, option)?.id ?? getScopeNodeId(node.id, option.kind, option.sobject, option.field);
      const isElsewhere = (option: RelatedOption) =>
        broughtAlong.includes(option.sobject) ||
        nodes.some((other) => other.node.sobject === option.sobject && other.node.id !== getId(option));
      const describe = facts.sourceDescribes[node.sobject];
      const parents = getRequiredParents(node, parent, facts);
      const children = describe && node.via.kind === 'root' ? getCommonChildren(describe, facts) : [];
      const suggestions = [...parents, ...children].map((option): ScopeSuggestion => ({
        ...option,
        id: getId(option),
        isRequired: option.kind === 'parent',
        isSelected: !!findRelated(node, option),
        isElsewhere: isElsewhere(option),
      }));
      return [node.id, suggestions];
    }),
  );
}
