import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import '../content-auth-script';

const EXTENSION_ORIGIN = 'moz-extension://3f0c2f6e-8a4b-4d1e-9c57-2b6d8e1a4f90';

vi.mock('webextension-polyfill', () => ({
  default: { runtime: { getURL: (path: string) => `moz-extension://3f0c2f6e-8a4b-4d1e-9c57-2b6d8e1a4f90/${path}`, sendMessage: vi.fn() } },
}));

// jsdom does not set `source` on messages sent with postMessage, so the events are dispatched directly
function sendMessage(message: string, source: MessageEventSource | null = window, origin = window.location.origin) {
  window.dispatchEvent(new MessageEvent('message', { data: { message }, source, origin }));
}

describe('content auth script', () => {
  let postMessage: ReturnType<typeof vi.spyOn>;

  beforeAll(() => {
    postMessage = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
  });

  afterEach(() => {
    postMessage.mockClear();
  });

  it('answers the page with the origin of this extension', () => {
    sendMessage('EXT_ORIGIN');

    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      { message: 'EXT_ORIGIN_RESPONSE', origin: EXTENSION_ORIGIN },
      window.location.origin,
    );
  });

  it('does not answer another window or origin', () => {
    sendMessage('EXT_ORIGIN', null);
    sendMessage('EXT_ORIGIN', window, 'https://example.com');

    expect(postMessage).not.toHaveBeenCalled();
  });
});
