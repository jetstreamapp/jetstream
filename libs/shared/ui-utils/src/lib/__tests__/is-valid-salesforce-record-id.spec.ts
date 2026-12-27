import { describe, expect, it } from 'vitest';
import { isValidSalesforceRecordId } from '../shared-ui-utils';

describe('isValidSalesforceRecordId', () => {
  it.each(['005000000000001', '005000000000001AAA', '0015g00000Abcde', '0015g00000AbcdeAAB'])('accepts %s', (recordId) => {
    expect(isValidSalesforceRecordId(recordId)).toBe(true);
  });

  it.each([
    ['nothing', undefined],
    ['an empty string', ''],
    ['too few characters', '00500000000000'],
    ['16 characters', '0050000000000001'],
    ['a wrong checksum', '005000000000001AAB'],
    ['longer text with an id at the start and a matching ending', '005000000000001 and more AAA'],
    ['an id with a trailing line break', '005000000000001\n'],
  ])('rejects %s', (_description, recordId) => {
    expect(isValidSalesforceRecordId(recordId)).toBe(false);
  });

  it('rejects a 15 character id when only 18 characters are allowed', () => {
    expect(isValidSalesforceRecordId('005000000000001', false)).toBe(false);
    expect(isValidSalesforceRecordId('005000000000001AAA', false)).toBe(true);
  });
});
