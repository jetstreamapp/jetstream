import { generateApiNameFromLabel, preparePayload } from '@jetstream/ui-core';
import { describe, expect, it, vi } from 'vitest';
import { getFieldValuesFromImportRow } from '../create-fields-import.utils';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
}));

describe('getFieldValuesFromImportRow', () => {
  it.each([
    [true, 'true'],
    ['TRUE', 'true'],
    ['true', 'true'],
    [false, 'false'],
    ['FALSE', 'false'],
    ['', ''],
    [undefined, undefined],
  ])('reads a sharing setting of %s as %s', (input, expected) => {
    const row = getFieldValuesFromImportRow({ type: 'MasterDetail', writerequiresmasterread: input });
    expect(row.writeRequiresMasterRead.value).toBe(expected);
  });

  it('converts numbers and dates in text columns to strings', () => {
    const row = getFieldValuesFromImportRow({
      type: 'Picklist',
      label: 2024,
      fullname: 'Year',
      valueset: 2024,
      description: new Date('2024-01-31T00:00:00.000Z'),
      inlinehelptext: new Date('2024-01-31T10:30:00.000Z'),
    });

    expect(row.valueSet.value).toBe('2024');
    expect(row.description.value).toBe('2024-01-31');
    expect(row.inlineHelpText.value).toBe('2024-01-31T10:30:00.000Z');
    expect(generateApiNameFromLabel(row.label.value as string)).toBe('X2024');
    expect(preparePayload(['Account'], [{ ...row, _picklistGlobalValueSet: false }])[0].valueSet.valueSetDefinition.value).toEqual([
      expect.objectContaining({ fullName: '2024', label: '2024' }),
    ]);
  });

  it('keeps a boolean default value for checkbox fields and converts any other default to a string', () => {
    expect(getFieldValuesFromImportRow({ type: 'Checkbox', defaultvalue: true }).defaultValue.value).toBe(true);
    expect(getFieldValuesFromImportRow({ type: 'Number', defaultvalue: 5 }).defaultValue.value).toBe('5');
  });
});
