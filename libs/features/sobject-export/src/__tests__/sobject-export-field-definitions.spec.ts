import { queryAllUsingOffset } from '@jetstream/shared/data';
import { tracker } from '@jetstream/shared/ui-utils';
import { SalesforceOrgUi } from '@jetstream/types';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { getExtendedFieldDefinitionData } from '../sobject-export-utils';

vi.mock('@jetstream/shared/data', () => ({
  describeSObject: vi.fn(),
  queryAllUsingOffset: vi.fn(),
}));

vi.mock('@jetstream/shared/ui-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/ui-utils')>()),
  tracker: { warn: vi.fn(), error: vi.fn() },
}));

const ORG = { uniqueId: 'org-1' } as SalesforceOrgUi;
const ELEVEN_OBJECTS = Array.from({ length: 11 }, (_, i) => `Object${i}__c`);

describe('getExtendedFieldDefinitionData', () => {
  beforeEach(() => {
    vi.mocked(queryAllUsingOffset).mockReset();
    vi.mocked(tracker.warn).mockReset();
  });

  test('stops after the first batch and does not report when the user cannot query FieldDefinition', async () => {
    vi.mocked(queryAllUsingOffset).mockRejectedValue(new Error("sObject type 'FieldDefinition' is not supported."));

    const result = await getExtendedFieldDefinitionData(ORG, ELEVEN_OBJECTS);

    expect(queryAllUsingOffset).toHaveBeenCalledTimes(1);
    expect(tracker.warn).not.toHaveBeenCalled();
    expect(result.fieldDefinitions).toEqual({});
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].sobject).toBe(ELEVEN_OBJECTS.join(', '));
    expect(result.errors[0].error).toContain("sObject type 'FieldDefinition' is not supported.");
  });

  test('keeps fetching the remaining batches after an unexpected failure', async () => {
    vi.mocked(queryAllUsingOffset)
      .mockRejectedValueOnce(new Error('Unexpected'))
      .mockResolvedValueOnce({
        queryResults: {
          records: [{ QualifiedApiName: 'Name', Description: 'The name', EntityDefinition: { QualifiedApiName: 'Object10__c' } }],
        },
      } as any);

    const result = await getExtendedFieldDefinitionData(ORG, ELEVEN_OBJECTS);

    expect(queryAllUsingOffset).toHaveBeenCalledTimes(2);
    expect(tracker.warn).toHaveBeenCalledTimes(1);
    expect(result.fieldDefinitions.Object10__c.Name.Description).toBe('The name');
    expect(result.errors).toEqual([{ sobject: ELEVEN_OBJECTS.slice(0, 10).join(', '), error: expect.stringContaining('Unexpected') }]);
  });

  test('returns no errors when every batch succeeds', async () => {
    vi.mocked(queryAllUsingOffset).mockResolvedValue({ queryResults: { records: [] } } as any);

    const result = await getExtendedFieldDefinitionData(ORG, ELEVEN_OBJECTS);

    expect(result.errors).toEqual([]);
  });
});
