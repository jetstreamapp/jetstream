import type { DescribeSObjectResult } from '@jetstream/types';

export interface FieldExclusion {
  field: string;
  reason: string;
}

interface ObjectHandler {
  /** Fields that must not be copied even though Salesforce reports them as writable */
  excludeFields?: (input: { scopeObjects: Set<string>; sourceDescribe: DescribeSObjectResult }) => FieldExclusion[];
  /** Added to the filter of every query that reads this object from the source */
  sourceFilter?: (sourceDescribe: DescribeSObjectResult) => { where: string; reason: string } | null;
  /** Shown before the run */
  warnings?: (input: { scopeObjects: Set<string> }) => string[];
}

const PRICE_LINE_ITEM: ObjectHandler = {
  excludeFields: () => [
    { field: 'TotalPrice', reason: 'Salesforce accepts the unit price or the total price, not both. The unit price is copied.' },
    { field: 'Product2Id', reason: 'The product is set through the price book entry' },
  ],
};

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

export function getHandlerWarnings(sobject: string, scopeObjects: Set<string>): string[] {
  return HANDLERS[sobject]?.warnings?.({ scopeObjects }) ?? [];
}
