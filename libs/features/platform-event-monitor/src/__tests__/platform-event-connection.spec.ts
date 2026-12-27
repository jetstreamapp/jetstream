import { SalesforceOrgUi } from '@jetstream/types';
import { CometD } from 'cometd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnect, init, subscribe, unsubscribe } from '../platform-event-monitor.utils';

type BayeuxMessage = { channel: string; id: string; subscription?: string };

/** Answers the real CometD client, `respond` returns the fields that are specific to each request */
function stubServer(respond: (message: BayeuxMessage) => Record<string, unknown> | null) {
  const requests: BayeuxMessage[] = [];
  class FakeXMLHttpRequest {
    readyState = 0;
    status = 0;
    responseText = '';
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    open() {}
    setRequestHeader() {}
    abort() {}
    send(body: string) {
      const messages: BayeuxMessage[] = JSON.parse(body);
      requests.push(...messages);
      const replies = messages.map((message) => ({ message, reply: respond(message) }));
      if (replies.some(({ reply }) => !reply)) {
        return;
      }
      setTimeout(() => {
        this.readyState = 4;
        this.status = 200;
        this.responseText = JSON.stringify(
          replies.map(({ message: { channel, id, subscription }, reply }) => ({ channel, id, subscription, ...reply })),
        );
        this.onload?.();
      });
    }
  }
  vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest);
  return { getRequests: (channel: string) => requests.filter((request) => request.channel === channel) };
}

const options = { serverUrl: 'http://localhost', defaultApiVersion: 'v65.0', selectedOrg: { uniqueId: 'org-a' } as SalesforceOrgUi };

describe('platform event connection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('stops retrying after the first handshake is rejected and still reports the reason', async () => {
    const server = stubServer(() => ({ successful: false, error: '403::Unauthorized', advice: { reconnect: 'handshake', interval: 0 } }));
    const onSubscribeError = vi.fn();
    const connection = init({ ...options, onSubscribeError });
    const result = expect(connection).rejects.toMatchObject({ successful: false });

    await vi.advanceTimersByTimeAsync(60_000);

    await result;
    expect(onSubscribeError).toHaveBeenCalledTimes(1);
    expect(server.getRequests('/meta/handshake')).toHaveLength(1);
  });

  it.each([
    ['401::Authentication invalid', true],
    ['403::Handshake denied', true],
    ['500::Server error', false],
  ])('asks the desktop app for a new session when the handshake fails with %s: %s', async (error, isReset) => {
    const resetStreamingSession = vi.fn(async () => undefined);
    vi.stubGlobal('electronAPI', { resetStreamingSession });
    stubServer(() => ({ successful: false, error, advice: { reconnect: 'none' } }));
    const result = expect(init(options)).rejects.toMatchObject({ successful: false });

    await vi.advanceTimersByTimeAsync(1_000);

    await result;
    expect(resetStreamingSession.mock.calls).toEqual(isReset ? [['org-a']] : []);
  });

  it('keeps the subscriptions of another client when a client is disconnected', async () => {
    let clientCount = 0;
    const server = stubServer(({ channel }) => {
      if (channel === '/meta/handshake') {
        clientCount++;
        return {
          successful: true,
          clientId: `client-${clientCount}`,
          version: '1.0',
          supportedConnectionTypes: ['long-polling'],
          advice: { reconnect: 'retry', interval: 0, timeout: 110_000 },
        };
      }
      // Long poll stays open
      return channel === '/meta/connect' ? null : { successful: true };
    });

    async function connect() {
      const connection = init(options);
      await vi.advanceTimersByTimeAsync(10);
      return connection;
    }
    const priorClient: CometD = await connect();
    subscribe({ cometd: priorClient, channel: '/event/Order__e' }, vi.fn());
    const currentClient: CometD = await connect();
    subscribe({ cometd: currentClient, channel: '/event/Order__e' }, vi.fn());
    subscribe({ cometd: currentClient, channel: '/event/Shipment__e' }, vi.fn());

    disconnect(priorClient);
    await vi.advanceTimersByTimeAsync(10);
    unsubscribe({ cometd: currentClient, channel: '/event/Order__e' });
    await vi.advanceTimersByTimeAsync(10);

    expect(server.getRequests('/meta/unsubscribe').map(({ subscription }) => subscription)).toEqual(['/event/Order__e']);
    // Still subscribed to the other event
    expect(currentClient.isDisconnected()).toBe(false);
  });
});
