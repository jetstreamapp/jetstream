import { SalesforceOrgUi } from '@jetstream/types';
import { fireToast } from '@jetstream/ui';
import { act, renderHook } from '@testing-library/react';
import { CometD } from 'cometd';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as platformEventUtils from '../platform-event-monitor.utils';
import { usePlatformEvent } from '../usePlatformEvent';

vi.mock('@jetstream/shared/data', () => ({
  clearCacheForOrg: vi.fn(),
  describeGlobal: vi.fn().mockResolvedValue({ data: { sobjects: [] } }),
  sobjectOperation: vi.fn(),
}));
vi.mock('@jetstream/ui', () => ({ fireToast: vi.fn() }));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return { fromAppState: {}, applicationCookieState: atom({ serverUrl: '', defaultApiVersion: 'v65.0' }) };
});
vi.mock('../platform-event-monitor.utils', () => ({
  init: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  unsubscribeAll: vi.fn(),
  disconnect: vi.fn(),
}));

const orgA = { uniqueId: 'org-a' } as SalesforceOrgUi;
const orgB = { uniqueId: 'org-b' } as SalesforceOrgUi;

let pendingConnections: { client: CometD; orgId: string; connect: () => void; fail: () => void }[];

async function setup() {
  const { result, rerender, unmount } = renderHook(({ org }) => usePlatformEvent({ selectedOrg: org }), { initialProps: { org: orgA } });
  await act(async () => undefined);
  return { result, unmount, selectOrg: async (org: SalesforceOrgUi) => act(async () => rerender({ org })) };
}

describe('usePlatformEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pendingConnections = [];
    vi.mocked(platformEventUtils.init).mockImplementation(
      ({ selectedOrg }) =>
        new Promise((resolve, reject) => {
          const client = { isDisconnected: () => false } as CometD;
          pendingConnections.push({
            client,
            orgId: selectedOrg.uniqueId,
            connect: () => resolve(client),
            fail: () => reject(new Error('Handshake failed')),
          });
        }),
    );
  });

  it('disconnects a client that finished connecting after the org changed and does not subscribe with it', async () => {
    const { result, selectOrg } = await setup();
    act(() => {
      result.current.subscribe('/event/Order__e');
    });
    await selectOrg(orgB);
    await act(async () => pendingConnections[0].connect());

    expect(platformEventUtils.disconnect).toHaveBeenCalledWith(pendingConnections[0].client);
    expect(platformEventUtils.subscribe).not.toHaveBeenCalled();

    act(() => {
      result.current.subscribe('/event/Order__e');
    });
    await act(async () => pendingConnections[1].connect());
    expect(pendingConnections[1].orgId).toBe('org-b');
    expect(platformEventUtils.subscribe).toHaveBeenCalledTimes(1);
    expect(vi.mocked(platformEventUtils.subscribe).mock.calls[0][0].cometd).toBe(pendingConnections[1].client);
  });

  it('disconnects a client that finished connecting after leaving the page', async () => {
    const { result, unmount } = await setup();
    act(() => {
      result.current.subscribe('/event/Order__e');
    });
    unmount();
    await act(async () => pendingConnections[0].connect());

    expect(platformEventUtils.disconnect).toHaveBeenCalledWith(pendingConnections[0].client);
  });

  it('does not report a failed connection for the prior org', async () => {
    const { result, selectOrg } = await setup();
    act(() => {
      result.current.subscribe('/event/Order__e');
    });
    await selectOrg(orgB);
    await act(async () => pendingConnections[0].fail());

    expect(fireToast).not.toHaveBeenCalled();
  });

  it('shares one connection between events subscribed to at the same time', async () => {
    const { result } = await setup();
    act(() => {
      result.current.subscribe('/event/Order__e');
      result.current.subscribe('/event/Shipment__e');
    });
    expect(pendingConnections).toHaveLength(1);

    await act(async () => pendingConnections[0].connect());
    expect(vi.mocked(platformEventUtils.subscribe).mock.calls.map(([{ channel }]) => channel)).toEqual([
      '/event/Order__e',
      '/event/Shipment__e',
    ]);
  });

  it('opens a new connection after a failed one', async () => {
    const { result } = await setup();
    act(() => {
      result.current.subscribe('/event/Order__e');
    });
    await act(async () => pendingConnections[0].fail());
    expect(fireToast).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.subscribe('/event/Order__e');
    });
    expect(pendingConnections).toHaveLength(2);
  });
});
