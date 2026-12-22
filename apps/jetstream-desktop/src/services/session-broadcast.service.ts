import { IpcEventChannel } from '@jetstream/desktop/types';
import { BrowserWindow, WebContents } from 'electron';

/**
 * Every window holds the signed-in account's data in memory, so when the session starts or ends the others are told
 * to check it again right away instead of on their next periodic check. The window that caused the change is skipped:
 * it already handles the change itself.
 */
export function broadcastSessionChanged({ exclude }: { exclude: WebContents }) {
  BrowserWindow.getAllWindows().forEach(({ webContents }) => {
    if (webContents !== exclude && !webContents.isDestroyed()) {
      webContents.send(IpcEventChannel.sessionChanged);
    }
  });
}
