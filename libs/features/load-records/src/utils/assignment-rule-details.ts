import { ensureArray, unSanitizeXml } from '@jetstream/shared/utils';
import { Maybe } from '@jetstream/types';
import isNil from 'lodash/isNil';

/**
 * XML has no notion of arrays or types, so a single child arrives as an object instead of an array
 * and text that looks like a boolean or number arrives as one.
 */
type XmlText = Maybe<string | number | boolean>;
type XmlList<T> = Maybe<T | T[]>;

interface AssignmentRuleCriteriaMetadata {
  field?: XmlText;
  operation?: XmlText;
  value?: XmlText;
  valueField?: XmlText;
}

interface AssignmentRuleEntryMetadata {
  assignedTo?: XmlText;
  assignedToType?: XmlText;
  booleanFilter?: XmlText;
  criteriaItems?: XmlList<AssignmentRuleCriteriaMetadata>;
  formula?: XmlText;
  template?: XmlText;
}

interface AssignmentRuleMetadata {
  fullName?: XmlText;
  ruleEntry?: XmlList<AssignmentRuleEntryMetadata>;
}

/** Metadata API `AssignmentRules` record, which holds every assignment rule for one object */
export interface AssignmentRulesMetadata {
  fullName?: XmlText;
  assignmentRule?: XmlList<AssignmentRuleMetadata>;
}

export interface AssignmentRuleEntry {
  /** Human readable criteria. Empty for a formula entry and for an entry that matches every record. */
  criteria: string[];
  /** Filter logic such as `1 AND (2 OR 3)`, where the numbers are positions in `criteria` */
  filterLogic: string | null;
  formula: string | null;
  assignedTo: string | null;
  assignedToType: string | null;
  emailTemplate: string | null;
}

export interface AssignmentRuleDetails {
  name: string;
  /** In evaluation order */
  entries: AssignmentRuleEntry[];
}

const OPERATION_LABELS: Record<string, string> = {
  equals: 'equals',
  notEqual: 'does not equal',
  lessThan: 'is less than',
  greaterThan: 'is greater than',
  lessOrEqual: 'is less than or equal to',
  greaterOrEqual: 'is greater than or equal to',
  contains: 'contains',
  notContain: 'does not contain',
  startsWith: 'starts with',
  includes: 'includes',
  excludes: 'excludes',
  within: 'is within',
};

/** The metadata response only has XML entities decoded for top-level properties, everything used here is nested. */
function getText(value: XmlText): string | null {
  return isNil(value) || value === '' ? null : unSanitizeXml(String(value));
}

function formatCriteria({ field, operation, value, valueField }: AssignmentRuleCriteriaMetadata): string {
  const operationText = getText(operation) ?? '';
  const comparedTo = getText(value) ?? getText(valueField) ?? '(blank)';
  return [getText(field), OPERATION_LABELS[operationText] ?? operationText, comparedTo].filter(Boolean).join(' ');
}

function normalizeEntry(entry: AssignmentRuleEntryMetadata): AssignmentRuleEntry {
  return {
    criteria: ensureArray<AssignmentRuleCriteriaMetadata>(entry.criteriaItems ?? []).map(formatCriteria),
    filterLogic: getText(entry.booleanFilter),
    formula: getText(entry.formula),
    assignedTo: getText(entry.assignedTo),
    assignedToType: getText(entry.assignedToType),
    emailTemplate: getText(entry.template),
  };
}

export function normalizeAssignmentRules(records: Maybe<AssignmentRulesMetadata>[]): AssignmentRuleDetails[] {
  return records
    .flatMap((record) => ensureArray<AssignmentRuleMetadata>(record?.assignmentRule ?? []))
    .map(({ fullName, ruleEntry }) => ({
      name: getText(fullName) ?? '',
      // An entry without any properties is parsed as an empty string
      entries: ensureArray<Maybe<AssignmentRuleEntryMetadata>>(ruleEntry ?? []).map((entry) => normalizeEntry(entry || {})),
    }));
}

/** Path of the setup page where an assignment rule and its entries are edited */
export function getAssignmentRuleSetupUrl(sobject: string, ruleId: string): string {
  const setupPage = sobject.toLowerCase() === 'case' ? 'CaseRules' : 'LeadRules';
  // rtype=1 is an assignment rule, the page is shared with auto-response and escalation rules
  const address = `/setup/own/entityruledetail.jsp?id=${ruleId.substring(0, 15)}&rtype=1&entity=${sobject}`;
  return `/lightning/setup/${setupPage}/page?address=${encodeURIComponent(address)}`;
}
