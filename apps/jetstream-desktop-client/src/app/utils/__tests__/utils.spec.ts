import { AddOrgError, SalesforceOrgUi } from '@jetstream/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addDesktopOrg } from '../utils';

const options = { serverUrl: 'https://desktop.test', loginUrl: 'https://login.salesforce.com' };

describe('addDesktopOrg', () => {
  const listeners = new Set<(org: SalesforceOrgUi) => void>();
  const failureListeners = new Set<(error: AddOrgError) => void>();
  const addOrg = vi.fn();
  const emitOrgAdded = (uniqueId: string) => Array.from(listeners).forEach((listener) => listener({ uniqueId } as SalesforceOrgUi));

  beforeEach(() => {
    listeners.clear();
    failureListeners.clear();
    addOrg.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('electronAPI', {
      addOrg,
      onOrgAdded: (listener: (org: SalesforceOrgUi) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onOrgAddFailed: (listener: (error: AddOrgError) => void) => {
        failureListeners.add(listener);
        return () => failureListeners.delete(listener);
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('gives an added org only to the flow that is waiting for it', async () => {
    const abandonedFlow = vi.fn();
    const currentFlow = vi.fn();
    await addDesktopOrg(options, abandonedFlow);
    await addDesktopOrg(options, currentFlow);

    emitOrgAdded('org-1');

    expect(currentFlow).toHaveBeenCalledExactlyOnceWith({ uniqueId: 'org-1' });
    expect(abandonedFlow).not.toHaveBeenCalled();
  });

  it('does not run the callback of a completed flow again', async () => {
    const completedFlow = vi.fn();
    const nextFlow = vi.fn();
    await addDesktopOrg(options, completedFlow);
    emitOrgAdded('org-1');
    await addDesktopOrg(options, nextFlow);
    emitOrgAdded('org-2');

    expect(completedFlow).toHaveBeenCalledExactlyOnceWith({ uniqueId: 'org-1' });
    expect(nextFlow).toHaveBeenCalledExactlyOnceWith({ uniqueId: 'org-2' });
    expect(listeners.size).toBe(0);
    expect(failureListeners.size).toBe(0);
  });

  it('reports a failure only to the flow that is waiting, and then stops waiting for an org', async () => {
    const abandonedFlowError = vi.fn();
    const currentFlow = vi.fn();
    const currentFlowError = vi.fn();
    await addDesktopOrg(options, vi.fn(), abandonedFlowError);
    await addDesktopOrg({ ...options, oauthClient: 'ECA' }, currentFlow, currentFlowError);
    expect(addOrg).toHaveBeenLastCalledWith(expect.objectContaining({ oauthClient: 'ECA' }));

    const error: AddOrgError = { error: 'app_not_installed', oauthClient: 'ECA' };
    Array.from(failureListeners).forEach((listener) => listener(error));
    emitOrgAdded('org-1');

    expect(currentFlowError).toHaveBeenCalledExactlyOnceWith(error);
    expect(abandonedFlowError).not.toHaveBeenCalled();
    expect(currentFlow).not.toHaveBeenCalled();
  });

  it('keeps the flow that is still pending when a new one could not be started', async () => {
    const pendingFlow = vi.fn();
    await addDesktopOrg(options, pendingFlow);
    addOrg.mockRejectedValueOnce(new Error('Salesforce could not be reached'));
    await expect(addDesktopOrg(options, vi.fn())).rejects.toThrow('could not be reached');

    emitOrgAdded('org-1');

    expect(pendingFlow).toHaveBeenCalledTimes(1);
  });
});
