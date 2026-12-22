import { JOB_CANCELED_ERROR_MESSAGE } from '@jetstream/shared/constants';
import type { SalesforceOrgUi } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pollAndDeployMetadataResultsWhenReady } from '../shared-ui-utils';

const { checkAndDeploy } = vi.hoisted(() => ({ checkAndDeploy: vi.fn() }));

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkMetadataRetrieveResultsAndDeployToTarget: checkAndDeploy,
}));

const org = { uniqueId: 'org' } as SalesforceOrgUi;

describe('pollAndDeployMetadataResultsWhenReady', () => {
  beforeEach(() => {
    checkAndDeploy.mockReset();
  });

  it('does not send another request once canceled, so the deployment is never submitted', async () => {
    let isCanceled = false;
    checkAndDeploy.mockImplementation(async () => {
      isCanceled = true;
      return { type: 'retrieve', results: {} };
    });

    await expect(
      pollAndDeployMetadataResultsWhenReady(org, org, 'id', {
        interval: 1,
        maxAttempts: 3,
        deployOptions: {},
        isCanceled: () => isCanceled,
      }),
    ).rejects.toThrow(JOB_CANCELED_ERROR_MESSAGE);
    expect(checkAndDeploy).toHaveBeenCalledTimes(1);
  });

  it('still returns a deployment that was submitted before it was canceled', async () => {
    let isCanceled = false;
    const deployment = { type: 'deploy', results: { id: 'deploy-id' } };
    checkAndDeploy.mockImplementation(async () => {
      isCanceled = true;
      return deployment;
    });

    await expect(
      pollAndDeployMetadataResultsWhenReady(org, org, 'id', { interval: 1, deployOptions: {}, isCanceled: () => isCanceled }),
    ).resolves.toEqual(deployment);
  });
});
