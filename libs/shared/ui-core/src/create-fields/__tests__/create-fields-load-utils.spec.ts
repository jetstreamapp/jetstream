import type { Field } from '@jetstream/types';
import { describe, expect, test } from 'vitest';
import { buildCustomFieldQuery, mapFieldToFieldValues } from '../create-fields-load-utils';
import type { CustomFieldMetadata } from '../create-fields-types';

describe('buildCustomFieldQuery', () => {
  test('only matches the field from the same namespace', () => {
    expect(buildCustomFieldQuery('Account', 'Status__c')).toContain(`DeveloperName = 'Status' AND NamespacePrefix = null LIMIT 1`);
    expect(buildCustomFieldQuery('Account', 'acme__Status__c')).toContain(`DeveloperName = 'Status' AND NamespacePrefix = 'acme' LIMIT 1`);
  });
});

describe('mapFieldToFieldValues default value', () => {
  const getField = (overrides: Partial<Field>) =>
    ({
      name: 'Start__c',
      label: 'Start',
      type: 'date',
      nillable: true,
      defaultValue: null,
      defaultValueFormula: null,
      ...overrides,
    }) as Field;

  test.each([
    ['metadata', { defaultValueFormula: 'NOW()' }, { defaultValue: 'TODAY()' }, 'TODAY()'],
    ['the describe formula when there is no metadata', { defaultValueFormula: 'TODAY()' }, undefined, 'TODAY()'],
    ['the describe value when there is no formula', { defaultValue: '5' }, undefined, '5'],
    ['nothing when there is no default', {}, { defaultValue: null }, ''],
  ])('uses %s', (_, field, metadata, expected) => {
    expect(mapFieldToFieldValues(getField(field), metadata as CustomFieldMetadata | undefined, 0)?.defaultValue.value).toBe(expected);
  });

  test('keeps checkbox defaults as booleans', () => {
    const field = getField({ type: 'boolean', defaultValue: true });
    expect(mapFieldToFieldValues(field, { defaultValue: 'true' } as CustomFieldMetadata, 0)?.defaultValue.value).toBe(true);
  });
});
