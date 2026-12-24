import type { SalesforceOrgUi } from '@jetstream/types';
import { describe, expect, test, vi } from 'vitest';
import { buildCustomFieldQuery } from '../create-fields-load-utils';
import type { CustomFieldMetadata, CustomFieldValueSet, EntityParticleRecord, FieldValues } from '../create-fields-types';
import {
  convertFormulaSecondaryTypeToEvaluatorType,
  ensureValidSecondaryType,
  fieldDefinitions,
  getCustomFieldSobject,
  getFieldPermissionFieldName,
  getFieldPermissionRecords,
  getInitialValues,
  getQueryForAllCustomFieldsForObjects,
  getSecondaryTypeFromType,
  mergeWithExistingFieldMetadata,
  prepareCreateFieldsCompositeRequests,
  preparePayload,
} from '../create-fields-utils';
import type { CreateFieldsResults } from '../useCreateFields';

const { genericRequestMock, queryAllUsingCursorMock } = vi.hoisted(() => ({
  genericRequestMock: vi.fn(),
  queryAllUsingCursorMock: vi.fn(),
}));

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  genericRequest: genericRequestMock,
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
    expect(buildCustomFieldQuery('Task', 'My_Field__c')).toContain(`EntityDefinition.QualifiedApiName = 'Activity'`);
    expect(buildCustomFieldQuery('Account', 'My_Field__c')).toContain(`EntityDefinition.QualifiedApiName = 'Account'`);
  });

  test('updates an existing Activity field that Salesforce lists under Task and Event', async () => {
    const existingFields: EntityParticleRecord[] = ['Task', 'Event'].map((sobject) => ({
      EntityDefinition: { QualifiedApiName: sobject },
      DurableId: `${sobject}.00N000000000001`,
      QualifiedApiName: 'My_Field__c',
    }));
    queryAllUsingCursorMock.mockResolvedValue({ queryResults: { records: existingFields } });
    genericRequestMock.mockResolvedValue({
      compositeResponse: [{ httpStatusCode: 200, referenceId: 'Activity_My_Field__c', body: { Metadata: { type: 'Text' } } }],
    });

    const [field] = preparePayload(['Task', 'Event'], [getTextFieldRow()]);
    const {
      createFieldsPayloads: [{ compositeRequest }],
    } = await prepareCreateFieldsCompositeRequests({} as SalesforceOrgUi, ['Task', 'Event'], 'v68.0', [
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

describe('create-fields-utils#getSecondaryTypeFromType', () => {
  test.each([
    ['boolean', 'Checkbox'],
    ['currency', 'Currency'],
    ['date', 'Date'],
    ['datetime', 'DateTime'],
    ['double', 'Number'],
    ['percent', 'Percent'],
    ['string', 'Text'],
    ['time', 'Time'],
  ])('maps describe type %s to %s', (input, expected) => {
    expect(getSecondaryTypeFromType(input)).toBe(expected);
  });
});

describe('create-fields-utils#updating existing fields', () => {
  const EXISTING_VALUE_SET: CustomFieldValueSet = {
    controllingField: 'Region__c',
    restricted: true,
    valueSetDefinition: {
      sorted: true,
      value: [
        { valueName: 'CA', label: 'Canada', default: false, isActive: null, color: null },
        { valueName: 'MX', label: 'Mexico', default: false, isActive: false },
        { valueName: 'US', label: 'United States', default: true, isActive: null, color: '#FF0000' },
      ],
    },
    valueSettings: [
      { valueName: 'CA', controllingFieldValue: ['North'] },
      { valueName: 'US', controllingFieldValue: ['North', 'South'] },
    ],
  };

  function getExistingMetadata(overrides: Partial<CustomFieldMetadata> = {}) {
    return {
      type: 'Picklist',
      label: 'Country',
      description: 'Existing description',
      inlineHelpText: null,
      formula: null,
      trackHistory: true,
      valueSet: EXISTING_VALUE_SET,
      ...overrides,
    } as CustomFieldMetadata;
  }

  function getPicklistRow(values: string[], firstAsDefault = false): FieldValues {
    const row = getInitialValues(0);
    row._picklistGlobalValueSet = false;
    row.type.value = 'Picklist';
    row.label.value = 'Country';
    row.fullName.value = 'Country';
    row.inlineHelpText.value = 'New help text';
    row.valueSet.value = values.join('\n');
    row.firstAsDefault.value = firstAsDefault;
    row.restricted.value = true;
    return row;
  }

  function mergePicklist(values: string[], { firstAsDefault = false, existing = getExistingMetadata() } = {}) {
    const [field] = preparePayload(['Account'], [getPicklistRow(values, firstAsDefault)]);
    return mergeWithExistingFieldMetadata(field, existing);
  }

  test('keeps the picklist details that the editor does not have', () => {
    const merged = mergePicklist(['CA', 'US']);
    expect(merged.inlineHelpText).toBe('New help text');
    expect(merged.valueSet).toEqual({
      controllingField: 'Region__c',
      restricted: true,
      valueSetDefinition: {
        sorted: true,
        value: [
          { fullName: 'CA', label: 'Canada', default: false, isActive: true },
          { fullName: 'US', label: 'United States', default: true, isActive: true, color: '#FF0000' },
          { fullName: 'MX', label: 'Mexico', default: false, isActive: false },
        ],
      },
      valueSettings: EXISTING_VALUE_SET.valueSettings,
    });
  });

  test('applies added, removed, and reactivated values', () => {
    const { valueSet } = mergePicklist(['MX', 'CA', 'BR']);
    expect(valueSet?.valueSetDefinition?.value).toEqual([
      { fullName: 'MX', label: 'Mexico', default: false, isActive: true },
      { fullName: 'CA', label: 'Canada', default: false, isActive: true },
      { fullName: 'BR', label: 'BR', default: false },
    ]);
    expect(valueSet?.valueSettings).toEqual([{ valueName: 'CA', controllingFieldValue: ['North'] }]);
  });

  test('lets the user choose or clear the first value as the default', () => {
    const getDefaults = (merged: ReturnType<typeof mergePicklist>) =>
      merged.valueSet?.valueSetDefinition?.value.filter((value) => value.default).map(({ fullName }) => fullName);

    expect(getDefaults(mergePicklist(['CA', 'US'], { firstAsDefault: true }))).toEqual(['CA']);
    const existing = getExistingMetadata({
      valueSet: { valueSetDefinition: { sorted: false, value: [{ valueName: 'CA', label: 'Canada', default: true }] } },
    });
    expect(getDefaults(mergePicklist(['CA'], { existing }))).toEqual([]);
  });

  test('keeps the dependency of a picklist that uses the same global value set', () => {
    const existing = getExistingMetadata({
      valueSet: { valueSetName: 'Countries', controllingField: 'Region__c', valueSettings: EXISTING_VALUE_SET.valueSettings },
    });
    const row = getPicklistRow([]);
    row._picklistGlobalValueSet = true;
    row.globalValueSet.value = 'Countries';
    expect(mergeWithExistingFieldMetadata(preparePayload(['Account'], [row])[0], existing).valueSet).toEqual(existing.valueSet);

    row.globalValueSet.value = 'Other';
    expect(mergeWithExistingFieldMetadata(preparePayload(['Account'], [row])[0], existing).valueSet).toEqual({ valueSetName: 'Other' });
  });

  test('keeps attributes the editor has no input for, but not ones the user cleared', () => {
    const merged = mergePicklist(['CA', 'US']);
    expect(merged.trackHistory).toBe(true);
    expect(merged).not.toHaveProperty('description');
  });

  test('does not keep attributes when the field type is changed', () => {
    const [field] = preparePayload(['Account'], [getPicklistRow(['CA'])]);
    expect(mergeWithExistingFieldMetadata(field, getExistingMetadata({ type: 'Text' }))).toBe(field);
    expect(mergeWithExistingFieldMetadata(field, getExistingMetadata({ formula: '"CA"' }))).toBe(field);
  });

  test('creates new fields, merges existing fields, and skips fields that cannot be updated', async () => {
    const fields = ['Country', 'New_Country', 'Broken', 'Filtered'].map((fullName) => {
      const row = getPicklistRow(['CA', 'US']);
      row.fullName.value = fullName;
      const [field] = preparePayload(['Account'], [row]);
      return { key: `Account_${fullName}__c`, field } as CreateFieldsResults;
    });
    queryAllUsingCursorMock.mockResolvedValue({
      queryResults: {
        records: ['Country', 'Broken', 'Filtered'].map((name, i) => ({
          EntityDefinition: { QualifiedApiName: 'Account' },
          DurableId: `Account.00N00000000000${i}`,
          QualifiedApiName: `${name}__c`,
        })),
      },
    });
    genericRequestMock.mockResolvedValue({
      compositeResponse: [
        { httpStatusCode: 200, referenceId: 'Account_Country__c', body: { Metadata: getExistingMetadata() } },
        { httpStatusCode: 500, referenceId: 'Account_Broken__c', body: [{ message: 'Unavailable' }] },
        {
          httpStatusCode: 200,
          referenceId: 'Account_Filtered__c',
          body: { Metadata: getExistingMetadata({ type: 'Lookup', lookupFilter: { active: true } }) },
        },
      ],
    });

    const { createFieldsPayloads, errorsByKey } = await prepareCreateFieldsCompositeRequests(
      {} as SalesforceOrgUi,
      ['Account'],
      'v68.0',
      fields,
    );

    expect(createFieldsPayloads).toHaveLength(1);
    const [updateRequest, createRequest, ...otherRequests] = createFieldsPayloads[0].compositeRequest;
    expect(updateRequest).toMatchObject({ method: 'PATCH', body: { Metadata: { valueSet: { controllingField: 'Region__c' } } } });
    expect(createRequest).toMatchObject({ method: 'POST', referenceId: 'Account_New_Country__c' });
    expect(otherRequests).toEqual([]);
    expect(errorsByKey).toEqual({
      Account_Broken__c: expect.stringContaining('Unavailable'),
      Account_Filtered__c: expect.stringContaining('lookup filter'),
    });
  });
});
