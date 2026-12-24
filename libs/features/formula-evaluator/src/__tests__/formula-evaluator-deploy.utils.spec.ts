import type { Field } from '@jetstream/types';
import { describe, expect, it, vi } from 'vitest';
import { getInitialFormulaField } from '../deploy/formula-evaluator-deploy.utils';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
}));

function getInitial(selectedField: Partial<Field> | null, orgNamespacePrefix: string | null = null) {
  return getInitialFormulaField({
    selectedField:
      selectedField && ({ name: 'Total__c', label: 'Total', type: 'string', precision: 0, scale: 0, ...selectedField } as Field),
    formula: '1 + 1',
    numberNullBehavior: 'ZERO',
    orgNamespacePrefix,
  });
}

describe('getInitialFormulaField', () => {
  it('starts out invalid for a new field', () => {
    expect(getInitial(null).isValid).toBe(false);
  });

  it('separates decimal places from the precision of numeric fields', () => {
    const { field, isValid } = getInitial({ type: 'currency', precision: 18, scale: 2 });
    expect(field.secondaryType.value).toBe('Currency');
    expect([field.precision.value, field.scale.value]).toEqual(['16', '2']);
    expect(isValid).toBe(true);
  });

  it('keeps the default precision for fields that are not numeric', () => {
    const { field, isValid } = getInitial({ type: 'datetime' });
    expect(field.secondaryType.value).toBe('DateTime');
    expect([field.precision.value, field.scale.value]).toEqual(['18', '0']);
    expect(isValid).toBe(true);
  });

  it.each([
    ['Total__c', null, 'Total'],
    ['myns__Total__c', 'myns', 'Total'],
    ['myns__customer__c', 'myns', 'customer'],
  ])('removes the suffix and org namespace from %s', (name, namespace, expected) => {
    const { field, isValid } = getInitial({ name }, namespace);
    expect(field.fullName.value).toBe(expected);
    expect(isValid).toBe(true);
  });

  it('is not valid for a field from another package', () => {
    const { field, isValid } = getInitial({ name: 'abc__customer__c' });
    expect(field.fullName.value).toBe('abc__customer');
    expect(isValid).toBe(false);
  });
});
