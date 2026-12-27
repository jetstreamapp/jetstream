import type { DescribeSObjectResult } from '@jetstream/types';
import type { SfRecord } from './types';

export interface FieldExclusion {
  field: string;
  reason: string;
}

interface ObjectHandler {
  /** Fields that must not be copied even though Salesforce reports them as writable */
  excludeFields?: (input: { scopeObjects: Set<string>; sourceDescribe: DescribeSObjectResult }) => FieldExclusion[];
  /** Added to the filter of every query that reads this object from the source */
  sourceFilter?: (sourceDescribe: DescribeSObjectResult) => { where: string; reason: string } | null;
  /** Fields read for the rules below, on top of the ones that are copied */
  extraQueryFields?: string[];
  /** Removes values Salesforce rejects for this particular record */
  adjustPayload?: (record: SfRecord, payload: SfRecord) => void;
  /** Values a new record cannot start with. The placeholder is sent on insert and the real value once everything else is written. */
  deferOnInsert?: (record: SfRecord, targetDescribe: DescribeSObjectResult | undefined) => { field: string; placeholder: unknown }[];
  /** Written to the records a run created before undo deletes them, for objects that cannot be deleted as they are */
  beforeDelete?: (targetDescribe: DescribeSObjectResult | null) => { field: string; value: string };
  /** Shown before the run */
  warnings?: (input: { scopeObjects: Set<string> }) => string[];
}

const PRICE_LINE_ITEM: ObjectHandler = {
  excludeFields: () => [
    { field: 'TotalPrice', reason: 'Salesforce accepts the unit price or the total price, not both. The unit price is copied.' },
    { field: 'Product2Id', reason: 'The product is set through the price book entry' },
  ],
};

/** The status a new order or contract starts with, which an org may have renamed */
function getDraftStatus(targetDescribe: DescribeSObjectResult | null | undefined): string {
  const values = targetDescribe?.fields.find(({ name }) => name === 'Status')?.picklistValues?.filter(({ active }) => active) ?? [];
  const draft = values.find(({ value }) => value === 'Draft') ?? values.find(({ defaultValue }) => defaultValue) ?? values[0];
  return draft?.value ?? 'Draft';
}

/** An activated order or contract can only be created as a draft, and an order only takes products while it is one */
function deferActivation(record: SfRecord, targetDescribe: DescribeSObjectResult | undefined) {
  if (!['A', 'Activated'].includes(record.StatusCode) || !record.Status) {
    return [];
  }
  return [{ field: 'Status', placeholder: getDraftStatus(targetDescribe) }];
}

const isPersonField = (fieldName: string) =>
  ['FirstName', 'LastName', 'MiddleName', 'Suffix', 'Salutation'].includes(fieldName) ||
  fieldName.startsWith('Person') ||
  fieldName.endsWith('__pc');

const AUTHORED: ObjectHandler = {
  warnings: () => [
    'The author and dates of these records cannot be copied: they will show the user running the migration and the time of the run.',
  ],
};

/**
 * What the engine knows about specific objects that "copy every writable field" gets wrong. Keep each rule small,
 * and say why in the reason: it is shown to the user next to the field.
 */
const HANDLERS: Record<string, ObjectHandler> = {
  Opportunity: {
    excludeFields: ({ scopeObjects }) =>
      scopeObjects.has('OpportunityContactRole')
        ? [
            {
              field: 'ContactId',
              reason: 'Setting it makes Salesforce create a contact role, which would duplicate the contact roles being migrated',
            },
          ]
        : [],
  },
  OpportunityLineItem: PRICE_LINE_ITEM,
  QuoteLineItem: PRICE_LINE_ITEM,
  OrderItem: PRICE_LINE_ITEM,
  Lead: {
    excludeFields: () =>
      ['ConvertedAccountId', 'ConvertedContactId', 'ConvertedOpportunityId', 'ConvertedDate', 'IsConverted'].map((field) => ({
        field,
        reason: 'Leads cannot be created as converted',
      })),
    sourceFilter: () => ({
      where: 'IsConverted = false',
      reason: 'Converted leads cannot be created through the API, so they are left out',
    }),
  },
  Contact: {
    // The contact of a person account is created with the account and cannot be written on its own
    sourceFilter: (sourceDescribe) =>
      sourceDescribe.fields.some(({ name }) => name === 'IsPersonAccount')
        ? { where: 'IsPersonAccount = false', reason: 'Contacts that belong to person accounts are created with their account' }
        : null,
  },
  Account: {
    excludeFields: ({ sourceDescribe }) =>
      sourceDescribe.fields.some(({ name }) => name === 'IsPersonAccount')
        ? [{ field: 'PersonContactId', reason: 'Set by Salesforce when a person account is created' }]
        : [],
    extraQueryFields: ['IsPersonAccount'],
    // The name of a person account is made of its parts, and a business account has none of the person fields
    adjustPayload: (record, payload) => {
      if (typeof record.IsPersonAccount !== 'boolean') {
        return;
      }
      Object.keys(payload).forEach((fieldName) => {
        if (record.IsPersonAccount ? fieldName === 'Name' : isPersonField(fieldName)) {
          delete payload[fieldName];
        }
      });
    },
  },
  AccountContactRelation: {
    sourceFilter: () => ({
      where: 'IsDirect = false',
      reason: 'Salesforce creates the direct relationship of a contact with its account, so only indirect ones are copied',
    }),
  },
  Order: {
    extraQueryFields: ['StatusCode'],
    deferOnInsert: deferActivation,
    beforeDelete: (targetDescribe) => ({ field: 'Status', value: getDraftStatus(targetDescribe) }),
    warnings: () => ['Activated orders are created as drafts and activated after their products are written.'],
  },
  Contract: {
    extraQueryFields: ['StatusCode'],
    deferOnInsert: deferActivation,
    warnings: () => [
      'Activated contracts are created as drafts and activated at the end. An activated contract may not be deletable by undo.',
    ],
  },
  CaseComment: AUTHORED,
  FeedItem: AUTHORED,
  FeedComment: AUTHORED,
  EmailMessage: {
    warnings: () => ['Email messages cannot be changed once created, so they are only ever inserted.'],
  },
  Task: {
    excludeFields: () => [{ field: 'RecurrenceActivityId', reason: 'Recurring series are rebuilt by Salesforce from the series record' }],
  },
  Event: {
    excludeFields: () => [{ field: 'RecurrenceActivityId', reason: 'Recurring series are rebuilt by Salesforce from the series record' }],
  },
};

export function getFieldExclusions(sobject: string, scopeObjects: Set<string>, sourceDescribe: DescribeSObjectResult): Map<string, string> {
  return new Map((HANDLERS[sobject]?.excludeFields?.({ scopeObjects, sourceDescribe }) ?? []).map(({ field, reason }) => [field, reason]));
}

export function getSourceFilter(sobject: string, sourceDescribe: DescribeSObjectResult | undefined) {
  return sourceDescribe ? (HANDLERS[sobject]?.sourceFilter?.(sourceDescribe) ?? null) : null;
}

export function getExtraQueryFields(sobject: string): string[] {
  return HANDLERS[sobject]?.extraQueryFields ?? [];
}

export function adjustPayload(sobject: string, record: SfRecord, payload: SfRecord): SfRecord {
  HANDLERS[sobject]?.adjustPayload?.(record, payload);
  return payload;
}

export function getDeferredOnInsert(sobject: string, record: SfRecord, targetDescribe: DescribeSObjectResult | undefined) {
  return HANDLERS[sobject]?.deferOnInsert?.(record, targetDescribe) ?? [];
}

export const needsChangeBeforeDelete = (sobject: string) => !!HANDLERS[sobject]?.beforeDelete;

export function getBeforeDelete(sobject: string, targetDescribe: DescribeSObjectResult | null) {
  return HANDLERS[sobject]?.beforeDelete?.(targetDescribe) ?? null;
}

export function getHandlerWarnings(sobject: string, scopeObjects: Set<string>): string[] {
  return HANDLERS[sobject]?.warnings?.({ scopeObjects }) ?? [];
}
