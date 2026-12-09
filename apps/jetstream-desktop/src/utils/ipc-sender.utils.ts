import { ENV } from '../config/environment';

const clientUrl = new URL(ENV.CLIENT_URL);

/**
 * True only for the top-level frame of a page served from the app's own origin. The preload (and so every IPC
 * call) is attached to windows the app creates, but a window can be navigated, and a subframe can host other
 * content, so the main process checks who is actually calling before it acts on a privileged request.
 *
 * Fails closed: a frame that has already gone away or whose url cannot be read is not trusted.
 */
export function isTrustedIpcSender(event: Pick<Electron.IpcMainInvokeEvent, 'senderFrame'>): boolean {
  try {
    const { senderFrame } = event;
    if (!senderFrame || senderFrame.parent !== null) {
      return false;
    }
    const senderUrl = URL.parse(senderFrame.url);
    return !!senderUrl && senderUrl.protocol === clientUrl.protocol && senderUrl.host === clientUrl.host;
  } catch {
    return false;
  }
}
