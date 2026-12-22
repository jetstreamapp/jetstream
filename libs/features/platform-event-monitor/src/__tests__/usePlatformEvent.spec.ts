import type { SalesforceOrgUi } from '@jetstream/types';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SubscribeOverrideFn, usePlatformEvent } from '../usePlatformEvent';

vi.mock('@jetstream/shared/data', () => ({
  clearCacheForOrg: vi.fn(),
  describeGlobal: vi.fn(async () => ({ data: { sobjects: [] } })),
  sobjectOperation: vi.fn(),
}));
vi.mock('@jetstream/ui', () => ({ fireToast: vi.fn() }));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return { applicationCookieState: atom({ serverUrl: '', defaultApiVersion: 'v66.0' }) };
});

const ORG = { uniqueId: 'org-1' } as SalesforceOrgUi;
const OTHER_ORG = { uniqueId: 'org-2' } as SalesforceOrgUi;

const subscribeOverrideFn: SubscribeOverrideFn = (setMessagesByChannel) => async (channel) => {
  setMessagesByChannel((item) => ({ ...item, [channel]: { channel, messages: [] } }));
};

describe('usePlatformEvent override subscriptions', () => {
  const unsubscribe = vi.fn();

  beforeEach(() => {
    unsubscribe.mockReset().mockResolvedValue(undefined);
  });

  async function renderWithSubscriptions() {
    const hook = renderHook(
      ({ selectedOrg }) => usePlatformEvent({ selectedOrg, subscribeOverrideFn, unsubscribeOverrideFn: () => unsubscribe }),
      { initialProps: { selectedOrg: ORG } },
    );
    await act(async () => {
      await hook.result.current.subscribe('/event/One__e');
      await hook.result.current.subscribe('/event/Two__e');
    });
    expect(unsubscribe).not.toHaveBeenCalled();
    return hook;
  }

  it('ends every subscription on unmount, even if one of them fails', async () => {
    unsubscribe.mockRejectedValueOnce(new Error('failed'));
    const { unmount } = await renderWithSubscriptions();
    unmount();
    expect(unsubscribe.mock.calls).toEqual([['/event/One__e'], ['/event/Two__e']]);
  });

  it('ends every subscription when the org changes', async () => {
    const { rerender } = await renderWithSubscriptions();
    await act(async () => rerender({ selectedOrg: OTHER_ORG }));
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });
});
