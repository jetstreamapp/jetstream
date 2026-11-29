import { logger } from '@jetstream/shared/client-logger';
import { useCallback, useRef } from 'react';
import { useGlobalEventHandler } from './useGlobalEventHandler';

const ICON_URL = '/assets/images/jetstream-icon-white-bg.png';

/**
 * Uses browser notifications to let user know that some process has finished while the tab is not active
 * If Jetstream has focus in the browser, then the notification will not be shown
 *
 * @param serverUrl
 * @returns
 */
export function useBrowserNotifications(serverUrl: string, isFocused?: () => boolean) {
  const notification = useRef<Notification | null>(null);

  const closeNotification = useCallback(() => {
    try {
      if (notification.current && typeof notification.current.close === 'function') {
        notification.current.close();
      }
    } catch (ex) {
      logger.error('[NOTIFICATION][CLOSE][ERROR]', ex);
    } finally {
      notification.current = null;
    }
  }, []);

  const visibilitychange = useCallback(
    (_event: Event) => {
      if (!document.hidden) {
        closeNotification();
      }
    },
    [closeNotification],
  );

  // Ensure notifications are cleared if the browser tab is closed. `pagehide` is used because Chrome is
  // phasing out `unload` and refuses to register the listener at all.
  const handlePageHide = useCallback(
    (_event: Event) => {
      closeNotification();
    },
    [closeNotification],
  );

  /**
   * Send notification to user if permission exists and the tab is not visible
   *
   * @param {string} title notification title
   * @param {string} body Body of notification
   * @param {string} tag Optional, used to optionally replace existing unread notification with new notification
   */
  const notifyUser = useCallback(
    async (title: string, options?: NotificationOptions) => {
      options = options || {};
      options.icon = `${serverUrl}${ICON_URL}`;
      options.badge = `${serverUrl}${ICON_URL}`;

      logger.info('[NOTIFICATION]', options);
      if (window.Notification && Notification.permission === 'granted' && (document.hidden || (isFocused && !isFocused()))) {
        notification.current = new Notification(title, options);
        notification.current.onclick = (_event: Event) => window.focus();
        notification.current.onerror = (event: Event) => logger.info('[NOTIFICATION][ERROR]', event);
      }
    },
    [serverUrl, isFocused],
  );

  useGlobalEventHandler('visibilitychange', visibilitychange, false);
  useGlobalEventHandler('pagehide', handlePageHide, false);

  return { notifyUser };
}
