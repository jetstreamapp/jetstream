import { SalesforceOrgUi } from '@jetstream/types';
import { firstValueFrom, toArray } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deployMetadata,
  getApexTriggersMetadata,
  getDuplicateRules,
  getValidationRulesMetadata,
  getWorkflowRulesMetadata,
} from '../automation-control-data-utils';
import { AutomationControlDeploymentItem, AutomationMetadataType, DeploymentItemMap, TableRowItem } from '../automation-control-types';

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

describe('deployMetadata', () => {
  function buildItem(type: AutomationMetadataType, id: string, overrides: Partial<AutomationControlDeploymentItem>) {
    return {
      status: 'Deploying' as const,
      metadata: { key: id, type, record: { Id: id } } as unknown as TableRowItem,
      deploy: { type, id, value: true, requireMetadataApi: type === 'DuplicateRule', ...overrides },
    };
  }

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.genericRequest.mockImplementation(async (_org, { body }) => ({
      compositeResponse: body.compositeRequest.map(({ referenceId }: { referenceId: string }) => ({ referenceId, httpStatusCode: 204 })),
    }));
    mocks.deployMetadataZip.mockResolvedValue({ id: 'deploy-1' });
  });

  it('reports items without retrieved metadata as failed and only submits the rest', async () => {
    const metadataDeploy = { FullName: 'Account.Ready', Metadata: { active: true } };
    const items: DeploymentItemMap = {
      ready: buildItem('ValidationRule', 'ready', { metadataDeploy }),
      missing: buildItem('ValidationRule', 'missing', { metadataDeploy: null }),
      missingFileBased: buildItem('DuplicateRule', 'missingFileBased', { metadataDeploy: null }),
    };

    const results = (await firstValueFrom(deployMetadata('v60.0', org, items).pipe(toArray()))).flat();
    const errorByKey = Object.fromEntries(results.map(({ key, deploymentItem }) => [key, deploymentItem.deployError?.[0].errorCode]));

    expect(errorByKey).toEqual({ ready: undefined, missing: 'METADATA_NOT_RETRIEVED', missingFileBased: 'METADATA_NOT_RETRIEVED' });
    expect(mocks.genericRequest).toHaveBeenCalledTimes(1);
    expect(mocks.genericRequest.mock.calls[0][1].body.compositeRequest).toHaveLength(1);
    expect(mocks.deployMetadataZip).not.toHaveBeenCalled();
  });
});
