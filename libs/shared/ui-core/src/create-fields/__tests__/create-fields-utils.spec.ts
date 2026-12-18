import type { SalesforceOrgUi } from '@jetstream/types';
import { describe, expect, test, vi } from 'vitest';
import { buildCustomFieldQuery } from '../create-fields-load-utils';
import type { EntityParticleRecord, FieldValues } from '../create-fields-types';
import {
  convertFormulaSecondaryTypeToEvaluatorType,
  ensureValidSecondaryType,
  fieldDefinitions,
  getCustomFieldSobject,
  getFieldPermissionFieldName,
  getFieldPermissionRecords,
  getInitialValues,
  getQueryForAllCustomFieldsForObjects,
  prepareCreateFieldsCompositeRequests,
  preparePayload,
} from '../create-fields-utils';
import type { CreateFieldsResults } from '../useCreateFields';

const { queryAllUsingCursorMock } = vi.hoisted(() => ({ queryAllUsingCursorMock: vi.fn() }));

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  queryAllUsingCursor: queryAllUsingCursorMock,
}));

describe('create-fields-utils#convertFormulaSecondaryTypeToEvaluatorType', () => {
  test.each([
    ['Checkbox', 'boolean'],
    ['Currency', 'number'],
    ['Date', 'date'],
    ['DateTime', 'datetime'],
    ['Number', 'number'],
    ['Percent', 'number'],
    ['Time', 'time'],
    ['Text', 'string'],
  ])('maps secondary type %s to %s', (input, expected) => {
    expect(convertFormulaSecondaryTypeToEvaluatorType(input)).toBe(expected);
  });

  // Imported fields can omit the secondaryType column, leaving the value undefined - it must not throw
  test.each([undefined, null])('returns string for missing secondary type (%s)', (input) => {
    expect(convertFormulaSecondaryTypeToEvaluatorType(input)).toBe('string');
  });

  test('returns string for an unknown secondary type', () => {
    expect(convertFormulaSecondaryTypeToEvaluatorType('SomethingElse')).toBe('string');
  });
});

describe('create-fields-utils#ensureValidSecondaryType', () => {
  test.each(['Checkbox', 'Currency', 'Date', 'DateTime', 'Number', 'Percent', 'Text', 'Time'])(
    'passes through the canonical value %s',
    (input) => {
      expect(ensureValidSecondaryType(input)).toBe(input);
    },
  );

  // Imported values only have their keys lowercased, so differently-cased values must still normalize to the canonical type
  test.each([
    ['checkbox', 'Checkbox'],
    ['currency', 'Currency'],
    ['DATETIME', 'DateTime'],
    ['  number  ', 'Number'],
  ])('normalizes %s to %s', (input, expected) => {
    expect(ensureValidSecondaryType(input)).toBe(expected);
  });

  test.each(['', 'SomethingElse'])('falls back to Text for an unknown value (%s)', (input) => {
    expect(ensureValidSecondaryType(input)).toBe('Text');
  });

  // XLSX parsing can yield non-string cell values - they must fall back to Text instead of throwing
  test.each([123, true, false, new Date(0), {}, [], undefined, null])('falls back to Text for a non-string value (%s)', (input) => {
    expect(ensureValidSecondaryType(input)).toBe('Text');
  });
});

describe.each(['fullName', 'relationshipName'] as const)('create-fields-utils#fieldDefinitions.%s.validate', (fieldName) => {
  const validate = fieldDefinitions[fieldName].validate!;
  // These validators only look at their own value
  const fieldValues = {} as FieldValues;

  test.each(['A', 'Account', 'My_Field', 'Field1', 'a1_b2_c3', 'A'.repeat(40)])('accepts a valid API name (%s)', (input) => {
    expect(validate(input, fieldValues)).toBe(true);
  });

  test.each(['', '1Field', '_Field', 'Field_', 'My__Field', 'My-Field', 'My Field', 'A'.repeat(41)])(
    'rejects an invalid API name (%s)',
    (input) => {
      expect(validate(input, fieldValues)).toBe(false);
    },
  );

  // Previously took quadratic time (CodeQL js/polynomial-redos) - a long near-miss must still return immediately
  test('rejects a long near-miss value without catastrophic backtracking', () => {
    const start = performance.now();
    expect(validate(`${'A'.repeat(50_000)}!`, fieldValues)).toBe(false);
    expect(performance.now() - start).toBeLessThan(100);
  });
});

describe('getQueryForAllCustomFieldsForObjects', () => {
  test('sorts by DurableId without a LIMIT so that it can be cursor paged', () => {
    const query = getQueryForAllCustomFieldsForObjects(['Account', 'Contact']);
    expect(query).toContain(`EntityDefinition.QualifiedApiName IN ('Account', 'Contact')`);
    expect(query).toContain(`QualifiedApiName LIKE '%__c'`);
    expect(query).toContain('ORDER BY DurableId ASC');
    expect(query).not.toContain('DurableId >');
    expect(query).not.toContain('LIMIT');
  });

  test('resumes after the provided DurableId cursor', () => {
    const query = getQueryForAllCustomFieldsForObjects(['Account'], 'Account.00N000000000001');
    expect(query).toContain(`QualifiedApiName LIKE '%__c' AND DurableId > 'Account.00N000000000001'`);
  });
});

describe('create-fields-utils#activity fields', () => {
  function getTextFieldRow(): FieldValues {
    const row = getInitialValues(0);
    row.label.value = 'My Field';
    row.fullName.value = 'My_Field';
    row.length.value = '20';
    return row;
  }

  test('maps Task and Event to Activity and leaves other objects alone', () => {
    expect(getCustomFieldSobject('Task')).toBe('Activity');
    expect(getCustomFieldSobject('event')).toBe('Activity');
    expect(getCustomFieldSobject('Account')).toBe('Account');
    expect(getCustomFieldSobject('Task__c')).toBe('Task__c');
  });

  test('creates a single Activity field when Task and Event are both selected', () => {
    const fields = preparePayload(['Task', 'Account', 'Event'], [getTextFieldRow()]);
    expect(fields.map(({ fullName }) => fullName)).toEqual(['Activity.My_Field__c', 'Account.My_Field__c']);
  });

  test('sets field permissions for Activity fields on Task', () => {
    expect(getFieldPermissionFieldName('Activity.My_Field__c')).toBe('Task.My_Field__c');
    expect(getFieldPermissionFieldName('Account.My_Field__c')).toBe('Account.My_Field__c');
    expect(getFieldPermissionFieldName('Activity')).toBe('Activity');

    const [record] = getFieldPermissionRecords('Activity.My_Field__c', 'Text', ['0PS1'], []);
    expect(record).toMatchObject({ Field: 'Task.My_Field__c', SobjectType: 'Task', ParentId: '0PS1' });
  });

  test('loads existing Task and Event field metadata from Activity', () => {
    expect(buildCustomFieldQuery('Task', 'My_Field')).toContain(`EntityDefinition.QualifiedApiName = 'Activity'`);
    expect(buildCustomFieldQuery('Account', 'My_Field')).toContain(`EntityDefinition.QualifiedApiName = 'Account'`);
  });

  test('updates an existing Activity field that Salesforce lists under Task and Event', async () => {
    const existingFields: EntityParticleRecord[] = ['Task', 'Event'].map((sobject) => ({
      EntityDefinition: { QualifiedApiName: sobject },
      DurableId: `${sobject}.00N000000000001`,
      QualifiedApiName: 'My_Field__c',
    }));
    queryAllUsingCursorMock.mockResolvedValue({ queryResults: { records: existingFields } });

    const [field] = preparePayload(['Task', 'Event'], [getTextFieldRow()]);
    const [{ compositeRequest }] = await prepareCreateFieldsCompositeRequests({} as SalesforceOrgUi, ['Task', 'Event'], 'v68.0', [
      { key: 'Activity_My_Field__c', label: field.fullName, sobject: 'Activity', field, state: 'NOT_STARTED', operation: 'INSERT' },
    ] as CreateFieldsResults[]);

    expect(compositeRequest).toHaveLength(1);
    expect(compositeRequest[0]).toMatchObject({
      method: 'PATCH',
      url: '/services/data/v68.0/tooling/sobjects/CustomField/00N000000000001',
      body: { FullName: 'Activity.My_Field__c' },
    });
  });
});
