import { DeployOptions, SalesforceOrgUi } from '@jetstream/types';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAddItemsToChangeset } from '../useAddItemsToChangeset';
import { useDeployMetadataBetweenOrgs } from '../useDeployMetadataBetweenOrgs';
import { useDeployMetadataPackage } from '../useDeployMetadataPackage';

const mocks = vi.hoisted(() => ({
  deployMetadataZip: vi.fn(),
  pollAndDeploy: vi.fn(),
  pollResults: vi.fn(),
  notifyUser: vi.fn(),
  saveHistory: vi.fn(),
}));

vi.mock('@jetstream/shared/data', () => ({
  deployMetadataZip: mocks.deployMetadataZip,
  getPackageXml: vi.fn().mockResolvedValue('<Package />'),
  retrieveMetadataFromListMetadata: vi.fn().mockResolvedValue({ id: 'retrieve-id' }),
}));

vi.mock('@jetstream/shared/ui-utils', () => ({
  pollAndDeployMetadataResultsWhenReady: mocks.pollAndDeploy,
  pollMetadataResultsUntilDone: mocks.pollResults,
  useBrowserNotifications: () => ({ notifyUser: mocks.notifyUser }),
}));

vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return { applicationCookieState: atom({ serverUrl: 'https://example.com' }) };
});

vi.mock('../deploy-metadata.utils', () => ({
  getDeployNotificationTitle: () => 'title',
  getNotificationMessageBody: () => 'body',
  saveHistory: mocks.saveHistory,
}));

const sourceOrg = { uniqueId: 'source' } as SalesforceOrgUi;
const destinationOrg = { uniqueId: 'destination' } as SalesforceOrgUi;
const deployOptions: DeployOptions = {};
const selectedMetadata = {};
const file = new ArrayBuffer(1);
const results = { id: 'deploy-id', done: true };

const useBetweenOrgs = () => useDeployMetadataBetweenOrgs(sourceOrg, destinationOrg, selectedMetadata, deployOptions);
const useChangeset = () => useAddItemsToChangeset(sourceOrg, { changesetName: 'name', changesetDescription: '', selectedMetadata });
const usePackage = () => useDeployMetadataPackage(destinationOrg, deployOptions, file);

describe('leaving the page while a deployment is starting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pollResults.mockResolvedValue(results);
  });

  it.each([
    { name: 'org to org', hook: useBetweenOrgs, submit: mocks.pollAndDeploy, response: { results: { id: 'deploy-id' }, zipFile: '' } },
    { name: 'changeset', hook: useChangeset, submit: mocks.pollAndDeploy, response: { results: { id: 'deploy-id' }, zipFile: '' } },
    { name: 'package', hook: usePackage, submit: mocks.deployMetadataZip, response: { id: 'deploy-id' } },
  ])('records a submitted $name deployment in history', async ({ hook, submit, response }) => {
    let resolveSubmit: (value: unknown) => void = () => undefined;
    submit.mockReturnValue(new Promise((resolve) => (resolveSubmit = resolve)));
    const { result, unmount } = renderHook(hook);

    let deployment: Promise<void> | undefined;
    await act(async () => {
      deployment = result.current.deployMetadata();
    });
    await vi.waitFor(() => expect(submit).toHaveBeenCalled());
    unmount();
    resolveSubmit(response);
    await deployment;

    expect(mocks.pollResults).toHaveBeenCalledWith(expect.anything(), 'deploy-id', expect.anything());
    expect(mocks.saveHistory).toHaveBeenCalledWith(expect.objectContaining({ results }));
    expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'org to org', hook: useBetweenOrgs },
    { name: 'changeset', hook: useChangeset },
  ])('cancels an $name deployment that was not submitted yet', async ({ hook }) => {
    mocks.pollAndDeploy.mockReturnValue(new Promise(() => undefined));
    const { result, unmount } = renderHook(hook);
    await act(async () => {
      result.current.deployMetadata();
    });
    await vi.waitFor(() => expect(mocks.pollAndDeploy).toHaveBeenCalled());
    const { isCanceled } = mocks.pollAndDeploy.mock.calls[0][3];

    expect(isCanceled()).toBe(false);
    unmount();
    expect(isCanceled()).toBe(true);
  });
});

describe('deploying a validated package', () => {
  it('sends the given package instead of retrieving the components again', async () => {
    vi.clearAllMocks();
    mocks.pollResults.mockResolvedValue(results);
    mocks.deployMetadataZip.mockResolvedValue({ id: 'deploy-id' });
    const packageToDeploy = btoa('zip content');

    const { result } = renderHook(() =>
      useDeployMetadataBetweenOrgs(sourceOrg, destinationOrg, selectedMetadata, deployOptions, packageToDeploy),
    );
    await act(async () => {
      await result.current.deployMetadata();
    });

    expect(mocks.pollAndDeploy).not.toHaveBeenCalled();
    const [org, deployedFile] = mocks.deployMetadataZip.mock.calls[0];
    expect(org).toBe(destinationOrg);
    expect(new TextDecoder().decode(deployedFile)).toBe('zip content');
    expect(mocks.saveHistory).toHaveBeenCalledWith(expect.objectContaining({ type: 'orgToOrg', sourceOrg, file: packageToDeploy }));
  });
});
