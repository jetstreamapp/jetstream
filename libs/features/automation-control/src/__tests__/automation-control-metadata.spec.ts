import { SalesforceOrgUi } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getApexTriggersMetadata,
  getDuplicateRules,
  getValidationRulesMetadata,
  getWorkflowRulesMetadata,
} from '../automation-control-data-utils';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  queryAll: vi.fn(),
  genericRequest: vi.fn(),
  deployMetadataZip: vi.fn(),
  getToolingRecords: vi.fn(),
}));

vi.mock('@jetstream/shared/data', () => ({
  query: mocks.query,
  queryAll: mocks.queryAll,
  genericRequest: mocks.genericRequest,
  deployMetadata: mocks.deployMetadataZip,
}));

vi.mock('@jetstream/shared/ui-utils', () => ({
  getOrgType: () => 'Developer',
  getToolingRecords: mocks.getToolingRecords,
  pollMetadataResultsUntilDone: async () => ({ success: true, details: { componentFailures: [] } }),
  tracker: { warn: () => undefined },
}));

const org = { uniqueId: 'org-1', orgNamespacePrefix: null } as unknown as SalesforceOrgUi;

function toQueryResults(records: unknown[]) {
  return { queryResults: { done: true, totalSize: records.length, records } };
}

describe('loading automation records', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // a single page of a larger result
    mocks.query.mockResolvedValue(toQueryResults([{ Id: '1' }]));
    mocks.queryAll.mockResolvedValue(toQueryResults([{ Id: '1' }, { Id: '2' }]));
  });

  it('loads every page of apex triggers and duplicate rules', async () => {
    expect(await getApexTriggersMetadata(org, ['Account'])).toHaveLength(2);
    expect(await getDuplicateRules(org, ['Account'])).toHaveLength(2);
  });

  it.each([
    { type: 'validation', load: getValidationRulesMetadata, nameField: 'ValidationName' },
    { type: 'workflow', load: getWorkflowRulesMetadata, nameField: 'Name' },
  ])('leaves out a deleted $type rule and names one whose details cannot be loaded', async ({ load, nameField }) => {
    mocks.queryAll.mockResolvedValue(
      toQueryResults([
        { Id: '1', [nameField]: 'First' },
        { Id: '2', [nameField]: 'Second' },
      ]),
    );
    const loaded = { referenceId: '1', httpStatusCode: 200, body: { Id: '1', FullName: 'Account.First', Metadata: { active: true } } };

    mocks.getToolingRecords.mockResolvedValue({
      compositeResponse: [loaded, { referenceId: '2', httpStatusCode: 404, body: [{ errorCode: 'NOT_FOUND', message: 'Gone' }] }],
    });
    expect(await load(org, 'v60.0', ['Account'])).toEqual([
      { Id: '1', [nameField]: 'First', FullName: 'Account.First', Metadata: { active: true } },
    ]);

    mocks.getToolingRecords.mockResolvedValue({
      compositeResponse: [loaded, { referenceId: '2', httpStatusCode: 500, body: [{ errorCode: 'UNKNOWN', message: 'Try later' }] }],
    });
    await expect(load(org, 'v60.0', ['Account'])).rejects.toThrow('rule Second: Try later');
  });
});
