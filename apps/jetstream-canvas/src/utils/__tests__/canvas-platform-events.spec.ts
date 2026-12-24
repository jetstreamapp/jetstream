import type { MessagesByChannel } from '@jetstream/feature/platform-event-monitor';
import { fireToast } from '@jetstream/ui';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { platformEventSubscribeFn } from '../canvas-platform-events';

vi.mock('@jetstream/ui', () => ({ fireToast: vi.fn() }));

const CHANNEL = '/event/Order__e';
const OTHER_CHANNEL = '/event/Other__e';

describe('platformEventSubscribeFn', () => {
  const subscribe = vi.fn();
  let messagesByChannel: MessagesByChannel;

  beforeEach(() => {
    vi.clearAllMocks();
    messagesByChannel = { [OTHER_CHANNEL]: { channel: OTHER_CHANNEL, messages: [] } };
    vi.stubGlobal('sr', { client: {} });
    vi.stubGlobal('Sfdc', { canvas: { client: { subscribe } } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function subscribeToChannel() {
    await platformEventSubscribeFn(
      (value) => {
        messagesByChannel = typeof value === 'function' ? value(messagesByChannel) : value;
      },
      () => vi.fn(),
    )(CHANNEL);
    return subscribe.mock.calls[0][1].onComplete as (payload: unknown) => void;
  }

  it('keeps the channel when Salesforce accepts the subscription', async () => {
    const onComplete = await subscribeToChannel();
    onComplete({ success: true, handle: [] });
    expect(Object.keys(messagesByChannel)).toEqual([OTHER_CHANNEL, CHANNEL]);
    expect(fireToast).not.toHaveBeenCalled();
  });

  it('removes the channel and shows the reason when Salesforce rejects the subscription', async () => {
    const onComplete = await subscribeToChannel();
    onComplete({ success: false, errorMessage: 'Not enabled' });
    expect(Object.keys(messagesByChannel)).toEqual([OTHER_CHANNEL]);
    expect(fireToast).toHaveBeenCalledWith({ type: 'error', message: `Error subscribing to event: ${CHANNEL}. Not enabled` });
  });
});
