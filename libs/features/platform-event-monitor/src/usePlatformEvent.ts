import { logger } from '@jetstream/shared/client-logger';
import { clearCacheForOrg, describeGlobal, sobjectOperation } from '@jetstream/shared/data';
import { tracker, useDebounce } from '@jetstream/shared/ui-utils';
import { getErrorMessage, orderValues } from '@jetstream/shared/utils';
import { Maybe, PlatformEventMessage, PlatformEventMessagePayload, SalesforceOrgUi } from '@jetstream/types';
import { fireToast } from '@jetstream/ui';
import { applicationCookieState } from '@jetstream/ui/app-state';
import { CometD } from 'cometd';
import { useAtom } from 'jotai';
import orderBy from 'lodash/orderBy';
import { useCallback, useEffect, useRef, useState } from 'react';
import { EventMessageUnsuccessful, PlatformEventObject } from './platform-event-monitor.types';
import * as platformEventUtils from './platform-event-monitor.utils';

export type MessagesByChannel = Record<string, { replayId?: number; channel: string; messages: PlatformEventMessagePayload[] }>;

export type SubscribeOverrideFn = (
  setMessagesByChannel: (value: React.SetStateAction<MessagesByChannel>) => void,
  onEvent: (replayId?: number) => (message: PlatformEventMessage) => void,
) => (channel: string, replayId?: number) => Promise<void>;

export type UnsubscribeOverrideFn = (
  setMessagesByChannel: (value: React.SetStateAction<MessagesByChannel>) => void,
) => (channel: string) => Promise<void>;

export interface PlatformEventDownloadData {
  headers: Record<string, string[]>;
  worksheets: Record<string, any[]>;
}

export function usePlatformEvent({
  selectedOrg,
  subscribeOverrideFn: maybeSubscribeOverrideFn,
  unsubscribeOverrideFn: maybeUnsubscribeOverrideFn,
}: {
  selectedOrg: SalesforceOrgUi;
  /**
   * Override function for subscribing to platform events
   * This is used in environments that do not use CometD directly, such as Canvas apps
   * The functions passed in must be stable
   */
  subscribeOverrideFn?: SubscribeOverrideFn;
  /**
   * Override function for unsubscribing to platform events
   * This is used in environments that do not use CometD directly, such as Canvas apps
   * The functions passed in must be stable
   */
  unsubscribeOverrideFn?: UnsubscribeOverrideFn;
}) {
  const isMounted = useRef(true);
  const cometD = useRef<CometD>(null);
  // Shared by subscribe calls made while the handshake is running, so they do not each open a connection
  const pendingConnection = useRef<Promise<CometD>>(null);
  // Incremented on org change and unmount, a handshake that started before that must not be used
  const latestConnectionId = useRef(0);
  const latestRequestId = useRef(0);
  const [{ serverUrl, defaultApiVersion }] = useAtom(applicationCookieState);
  const [platformEvents, setPlatformEvents] = useState<PlatformEventObject[]>([]);
  const [loadingPlatformEvents, setPlatformLoadingEvents] = useState<boolean>(false);
  const [hasPlatformEvents, setHasPlatformEvents] = useState(true);
  const [platformEventFetchError, setPlatformEventFetchError] = useState<Maybe<string>>(null);
  const [messagesByChannel, setMessagesByChannel] = useState<MessagesByChannel>({});
  const debouncedMessagesByChannel = useDebounce(messagesByChannel);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (selectedOrg) {
      setMessagesByChannel({});
      return () => {
        latestConnectionId.current++;
        pendingConnection.current = null;
        if (cometD.current) {
          platformEventUtils.disconnect(cometD.current);
          cometD.current = null;
        }
      };
    }
  }, [selectedOrg]);

  const fetchPlatformEvents = useCallback(
    async (clearCache = false) => {
      const requestId = ++latestRequestId.current;
      const isSuperseded = () => !isMounted.current || requestId !== latestRequestId.current;
      try {
        if (clearCache) {
          await clearCacheForOrg(selectedOrg);
        }
        setPlatformLoadingEvents(true);
        setPlatformEventFetchError(null);
        const platformEvents = orderBy(
          (await describeGlobal(selectedOrg)).data.sobjects
            .filter((obj) => (obj.name.endsWith('__e') || obj.name.endsWith('Event') || obj.name.endsWith('EventStream')) && !obj.queryable)
            .map(({ name, label }): PlatformEventObject => {
              return {
                name,
                label,
                channel: name.endsWith('ChangeEvent') ? `/data/${name}` : `/event/${name}`,
                type: name.endsWith('ChangeEvent') ? 'CHANGE_EVENT' : name.endsWith('__e') ? 'PLATFORM_EVENT' : 'PLATFORM_EVENT_STANDARD',
              };
            }),
          [(obj) => obj.name.endsWith('__e'), (obj) => obj.name.endsWith('ChangeEvent'), 'label'],
          ['desc', 'asc', 'asc'],
        );
        if (!isSuperseded()) {
          setPlatformEvents(platformEvents);
          setPlatformLoadingEvents(false);
          setHasPlatformEvents(platformEvents.length > 0);
        }
      } catch (ex) {
        if (!isSuperseded()) {
          setPlatformEventFetchError(getErrorMessage(ex));
        }
        tracker.error('Fetch platform event error', ex);
      }
    },
    [selectedOrg],
  );

  useEffect(() => {
    if (selectedOrg) {
      fetchPlatformEvents();
    }
  }, [fetchPlatformEvents, selectedOrg]);

  const onEvent = useCallback(
    (replayId?: number) => (message: PlatformEventMessage) => {
      logger.log('[PLATFORM EVENT][RECEIVED]', message);
      if (isMounted.current) {
        const { data } = message;
        const channel = message.channel.replace('/event/', '');
        setMessagesByChannel((item) => {
          item = { ...item };
          item[channel] = { ...(item[channel] || { messages: [], replayId, channel: message.channel }) };
          const newMessages = [data].concat(item[channel].messages);

          // Order and de-duplicate events by replayId
          const eventsByEventId = newMessages.reduce((acc: Record<number, PlatformEventMessagePayload<any>>, val) => {
            acc[`${val.event.replayId}`] = val;
            return acc;
          }, {});

          item[channel].messages = orderValues(Object.keys(eventsByEventId)).map(
            (replayId) => eventsByEventId[replayId as unknown as number],
          );
          return item;
        });
      }
    },
    [],
  );

  const handleSubscribeError = useCallback((message: EventMessageUnsuccessful) => {
    logger.warn('[PLATFORM EVENT][ERROR]', message);
    if (message.subscription) {
      fireToast({ type: 'error', message: `Error subscribing to event: ${message.subscription}. ${message.error}` });
      setMessagesByChannel((item) => {
        return Object.keys(item)
          .filter((key) => key !== message.subscription)
          .reduce((output: MessagesByChannel, key) => {
            output[key] = item[key];
            return output;
          }, {});
      });
    } else if (message.channel === '/meta/handshake') {
      fireToast({ type: 'error', message: `Error subscribing to event: ${message.failure?.reason || 'Unknown reason'}.` });
    } else {
      fireToast({ type: 'error', message: `There was an unknown error subscribing to the event` });
    }
  }, []);

  const subscribe = useCallback(
    async (channel: string, replayId?: number) => {
      const connectionId = latestConnectionId.current;
      const isSuperseded = () => connectionId !== latestConnectionId.current;
      try {
        if (selectedOrg) {
          if (!cometD.current || cometD.current.isDisconnected()) {
            pendingConnection.current ??= platformEventUtils.init({
              defaultApiVersion,
              selectedOrg,
              serverUrl,
              onSubscribeError: (message) => {
                if (!isSuperseded()) {
                  handleSubscribeError(message);
                }
              },
            });
            const connection = pendingConnection.current;
            try {
              const cometd = await connection;
              if (isSuperseded()) {
                // Safe to call for every waiting subscribe, disconnecting a disconnected client does nothing
                platformEventUtils.disconnect(cometd);
                return;
              }
              cometD.current = cometd;
            } finally {
              if (pendingConnection.current === connection) {
                pendingConnection.current = null;
              }
            }
          }

          const cometd = cometD.current;
          platformEventUtils.subscribe({ cometd, channel, replayId }, onEvent(replayId));

          setMessagesByChannel((item) => {
            item = { ...item };
            item[channel] = { messages: [], channel, replayId };
            return item;
          });
        }
      } catch (ex) {
        logger.warn('[PLATFORM EVENT][ERROR]', getErrorMessage(ex));
        if (!isSuperseded()) {
          fireToast({ type: 'error', message: 'Error connecting to Salesforce' });
        }
      }
    },
    [defaultApiVersion, handleSubscribeError, onEvent, selectedOrg, serverUrl],
  );

  const unsubscribe = useCallback(
    async (channel: string) => {
      try {
        if (cometD.current) {
          const cometd = cometD.current;
          platformEventUtils.unsubscribe({ cometd, channel });

          setMessagesByChannel((item) => {
            return Object.keys(item)
              .filter((key) => key !== channel)
              .reduce((output: MessagesByChannel, key) => {
                output[key] = item[key];
                return output;
              }, {});
          });
        }
      } catch (ex) {
        logger.warn('[PLATFORM EVENT][ERROR] unsubscribing', getErrorMessage(ex));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedOrg],
  );

  const publish = useCallback(
    async (platformEventName: string, body: any): Promise<string> => {
      const results = (await sobjectOperation(selectedOrg, platformEventName, 'create', { records: [body] }))[0];
      const message = results.errors[0].message;
      if (results.success === false) {
        throw new Error(message);
      }
      // very strange, but the id of the event is in the errors array
      return message;
    },
    [selectedOrg],
  );

  const subscribeOverrideRef = useRef(maybeSubscribeOverrideFn ? maybeSubscribeOverrideFn(setMessagesByChannel, onEvent) : undefined);
  const unsubscribeOverrideRef = useRef(maybeUnsubscribeOverrideFn ? maybeUnsubscribeOverrideFn(setMessagesByChannel) : undefined);

  const messagesByChannelRef = useRef(messagesByChannel);
  useEffect(() => {
    messagesByChannelRef.current = messagesByChannel;
  }, [messagesByChannel]);

  // Override subscriptions live outside of this component, so they keep delivering events unless each one is ended
  useEffect(() => {
    return () => {
      Object.keys(messagesByChannelRef.current).forEach((channel) => {
        unsubscribeOverrideRef.current?.(channel).catch((ex) => {
          logger.warn('[PLATFORM EVENT][ERROR] unsubscribing', getErrorMessage(ex));
        });
      });
    };
  }, [selectedOrg]);

  const clearAndUnsubscribeFromAll = useCallback(async (): Promise<void> => {
    try {
      if (cometD.current) {
        const cometd = cometD.current;
        platformEventUtils.unsubscribeAll({ cometd });
      } else if (unsubscribeOverrideRef.current) {
        const channels = Object.keys(messagesByChannel);
        for (const channel of channels) {
          await unsubscribeOverrideRef.current(channel);
        }
      }
      setMessagesByChannel({});
    } catch (ex) {
      logger.warn('[PLATFORM EVENT][ERROR] unsubscribing', getErrorMessage(ex));
    }
  }, [messagesByChannel]);

  const clearAllEvents = useCallback(async (): Promise<void> => {
    setMessagesByChannel((prevValue) => {
      const newValue = { ...prevValue };
      Object.keys(newValue).forEach((key) => {
        newValue[key].messages = [];
      });
      return newValue;
    });
  }, []);

  const prepareDownloadData = useCallback((messagesByChannel: MessagesByChannel): PlatformEventDownloadData => {
    const output: PlatformEventDownloadData = {
      headers: {},
      worksheets: {},
    };

    Object.keys(messagesByChannel)
      .filter((key) => messagesByChannel[key].messages.length)
      .forEach((key) => {
        const { messages, channel } = messagesByChannel[key];
        output.worksheets[key] = messages.map(({ event, payload }) => ({
          channel,
          ...payload,
          ...event,
        }));
        output.headers[key] = ['EventApiName', 'channel', 'EventUuid', 'replayId', ...Object.keys(messages[0].payload)];
      });

    logger.log('[PLATFORM EVENT][DOWNLOAD]', output);
    return output;
  }, []);

  return {
    hasPlatformEvents,
    platformEventFetchError,
    platformEvents,
    messagesByChannel: debouncedMessagesByChannel,
    loadingPlatformEvents,
    clearAndUnsubscribeFromAll,
    clearAllEvents,
    fetchPlatformEvents,
    prepareDownloadData,
    publish,
    subscribe: subscribeOverrideRef.current || subscribe,
    unsubscribe: unsubscribeOverrideRef.current || unsubscribe,
  };
}
