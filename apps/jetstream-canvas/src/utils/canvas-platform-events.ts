import type { MessagesByChannel, SubscribeOverrideFn, UnsubscribeOverrideFn } from '@jetstream/feature/platform-event-monitor';
import { logger } from '@jetstream/shared/client-logger';
import { PlatformEventMessage } from '@jetstream/types';
import { fireToast } from '@jetstream/ui';

function omitChannel(messagesByChannel: MessagesByChannel, channel: string): MessagesByChannel {
  return Object.fromEntries(Object.entries(messagesByChannel).filter(([key]) => key !== channel));
}

export const platformEventSubscribeFn: SubscribeOverrideFn = (setMessagesByChannel, onEvent) => {
  return async (channel, replayId) => {
    const callbackFn = onEvent(replayId);
    const onData = (payload: PlatformEventMessage) => {
      logger.log('[CANVAS][PLATFORM EVENT][RECEIVED]', payload);
      callbackFn(payload);
    };
    const onComplete = (payload: { success: true; handle: string[] } | { success: false; errorMessage: string }) => {
      logger.log('[CANVAS][PLATFORM EVENT][SUBSCRIBE]', payload);
      if (payload.success === false) {
        fireToast({ type: 'error', message: `Error subscribing to event: ${channel}. ${payload.errorMessage || 'Unknown reason'}` });
        setMessagesByChannel((item) => omitChannel(item, channel));
      }
    };
    setMessagesByChannel((item) => {
      item = { ...item };
      item[channel] = { messages: [], channel, replayId };
      return item;
    });
    window.Sfdc.canvas.client.subscribe(window.sr.client, {
      name: 'sfdc.streamingapi',
      params: { topic: channel },
      onData,
      onComplete,
    });
  };
};

export const platformEventUnsubscribeFn: UnsubscribeOverrideFn = (setMessagesByChannel) => {
  return async (channel) => {
    window.Sfdc.canvas.client.unsubscribe(window.sr.client, { name: 'sfdc.streamingapi', params: { topic: channel } });
    setMessagesByChannel((item) => omitChannel(item, channel));
  };
};
