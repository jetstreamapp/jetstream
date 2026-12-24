import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformEventMonitor } from '../PlatformEventMonitor';
import type { PlatformEventObject } from '../platform-event-monitor.types';

const mocks = vi.hoisted(() => ({
  platformEvents: [] as unknown[],
  // Stable across renders, as it is in the real hook
  messagesByChannel: {},
  publisherCard: vi.fn((_props: unknown) => null),
}));

vi.hoisted(() => {
  // The `@jetstream/ui` barrel reads `ResizeObserver` while it is being evaluated
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

vi.mock('@jetstream/shared/data', () => ({}));
vi.mock('@jetstream/ui-core', () => ({}));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return {
    applicationCookieState: atom({ serverUrl: '' }),
    googleDriveAccessState: atom({}),
    selectedOrgState: atom({ uniqueId: 'org-a' }),
  };
});
vi.mock('../usePlatformEvent', () => ({
  usePlatformEvent: () => ({ hasPlatformEvents: true, platformEvents: mocks.platformEvents, messagesByChannel: mocks.messagesByChannel }),
}));
vi.mock('../PlatformEventMonitorListenerCard', () => ({ PlatformEventMonitorListenerCard: () => null }));
vi.mock('../PlatformEventMonitorPublisherCard', () => ({ PlatformEventMonitorPublisherCard: mocks.publisherCard }));

const customEvent: PlatformEventObject = { name: 'Order__e', label: 'Order', channel: '/event/Order__e', type: 'PLATFORM_EVENT' };
const standardEvent: PlatformEventObject = {
  name: 'BatchApexErrorEvent',
  label: 'Batch Apex Error',
  channel: '/event/BatchApexErrorEvent',
  type: 'PLATFORM_EVENT_STANDARD',
};

describe('PlatformEventMonitor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('removes the prior publishable events when the new list has none', () => {
    mocks.platformEvents = [customEvent];
    const { rerender } = render(<PlatformEventMonitor />);
    expect(mocks.publisherCard.mock.lastCall?.[0]).toMatchObject({ selectedPublishEvent: 'Order__e' });

    mocks.platformEvents = [standardEvent];
    rerender(<PlatformEventMonitor />);

    expect(mocks.publisherCard.mock.lastCall?.[0]).toMatchObject({ selectedPublishEvent: null, platformEventsList: [] });
  });
});
