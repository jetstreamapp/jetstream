import { describe, expect, it, vi } from 'vitest';
import { isTrustedIpcSender } from '../ipc-sender.utils';

vi.mock('../../config/environment', () => ({ ENV: { CLIENT_URL: 'app://jetstream/client/index.html' } }));

const frame = (url: string, parent: unknown = null) => ({ senderFrame: { url, parent } }) as unknown as Electron.IpcMainInvokeEvent;

describe('isTrustedIpcSender', () => {
  it.each(['app://jetstream/client/index.html', 'app://jetstream/client/index.html?settings=1#/settings', 'app://jetstream/anything'])(
    'trusts the top frame of the app page %s',
    (url) => {
      expect(isTrustedIpcSender(frame(url))).toBe(true);
    },
  );

  it.each([
    ['another origin', 'https://evil.example/client/index.html'],
    ['the app host on another scheme', 'https://jetstream/client/index.html'],
    ['another app host', 'app://other/client/index.html'],
    ['a file url', 'file:///tmp/page.html'],
    ['an empty url', ''],
  ])('does not trust %s', (_description, url) => {
    expect(isTrustedIpcSender(frame(url))).toBe(false);
  });

  it('does not trust a subframe, even of the app origin', () => {
    expect(isTrustedIpcSender(frame('app://jetstream/client/index.html', {}))).toBe(false);
  });

  it('does not trust a frame that no longer exists', () => {
    expect(isTrustedIpcSender({ senderFrame: null } as unknown as Electron.IpcMainInvokeEvent)).toBe(false);
  });

  it('fails closed when the frame cannot be inspected', () => {
    const detachedFrame = {
      get senderFrame(): never {
        throw new Error('Render frame was disposed');
      },
    };

    expect(isTrustedIpcSender(detachedFrame as unknown as Electron.IpcMainInvokeEvent)).toBe(false);
  });
});
