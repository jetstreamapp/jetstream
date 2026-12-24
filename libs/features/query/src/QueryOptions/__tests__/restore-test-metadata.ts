import type { ChildRelationship, DescribeSObjectResult, Field, SalesforceOrgUi } from '@jetstream/types';

/** Kept apart from the render helpers so that a mock of `@jetstream/shared/data` can import it without a circular import */

function makeField(name: string, type: Field['type'], overrides: Partial<Field> = {}): Field {
  return {
    name,
    label: name,
    type,
    filterable: true,
    sortable: true,
    groupable: true,
    custom: name.endsWith('__c'),
    caseSensitive: false,
    referenceTo: [],
    relationshipName: null,
    picklistValues: [],
    ...overrides,
  } as unknown as Field;
}

const picklistValues = ['Open', 'Closed Won'].map((value) => ({ value, label: value, active: true, defaultValue: false }));

function makeDescribe(name: string, fields: Field[], childRelationships: Partial<ChildRelationship>[] = []): DescribeSObjectResult {
  return {
    name,
    label: name,
    fields,
    childRelationships,
    supportedScopes: [{ name: 'mine', label: 'Mine' }],
  } as unknown as DescribeSObjectResult;
}

const DESCRIBES: Record<string, DescribeSObjectResult> = {
  Opportunity: makeDescribe(
    'Opportunity',
    [
      makeField('Id', 'id'),
      makeField('Name', 'string'),
      makeField('StageName', 'picklist', { picklistValues: picklistValues as Field['picklistValues'] }),
      makeField('Interests__c', 'multipicklist', { picklistValues: picklistValues as Field['picklistValues'] }),
      makeField('Amount', 'currency'),
      makeField('CloseDate', 'date'),
      makeField('CreatedDate', 'datetime'),
      makeField('IsWon', 'boolean'),
      makeField('External__c', 'string', { caseSensitive: true }),
      makeField('Location__c', 'location'),
      makeField('OwnerId', 'reference', { relationshipName: 'Owner', referenceTo: ['User'] }),
    ],
    [{ relationshipName: 'OpportunityLineItems', childSObject: 'OpportunityLineItem' }],
  ),
  User: makeDescribe('User', [makeField('Id', 'id'), makeField('Name', 'string'), makeField('Email', 'email')]),
  Account: makeDescribe('Account', [makeField('Id', 'id'), makeField('Name', 'string'), makeField('Phone', 'phone')]),
  OpportunityLineItem: makeDescribe('OpportunityLineItem', [
    makeField('Id', 'id'),
    makeField('Name', 'string'),
    makeField('Quantity', 'double'),
  ]),
  Event: makeDescribe('Event', [
    makeField('Id', 'id'),
    makeField('Subject', 'string'),
    makeField('WhatId', 'reference', { relationshipName: 'What', referenceTo: ['Account', 'Opportunity'] }),
  ]),
};

export const describeGlobalMock = async () => ({
  data: { sobjects: Object.values(DESCRIBES).map(({ name, label }) => ({ name, label })) },
});

export const describeSObjectMock = async (_org: SalesforceOrgUi, name: string) => ({ data: DESCRIBES[name] });
