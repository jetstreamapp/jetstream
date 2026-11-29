import { ConfirmationDialog } from '@jetstream/ui';
import * as fromAppState from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { FunctionComponent, useCallback, useEffect, useRef, useState } from 'react';
import { BlockerFunction, Location, useBlocker } from 'react-router';

export interface NavigationBlockerProps {
  /**
   * Lets an app satisfy a blocked navigation some other way (desktop opens Settings in its own window).
   * Return true when handled: the navigation is cancelled and no prompt is shown.
   */
  onBlockedNavigation?: (nextLocation: Location) => boolean;
}

/**
 * Prompts before an in-app navigation (link, `navigate()`, browser Back/Forward) leaves the current page while an
 * action is in progress (see `ConfirmPageChange`). Tab close / refresh is handled by `ConfirmPageChange` itself.
 *
 * React Router only supports one active blocker per router, so this must be the only `useBlocker` call in an app -
 * mount it once in the app shell and never call `useBlocker` from feature components.
 */
export const NavigationBlocker: FunctionComponent<NavigationBlockerProps> = ({ onBlockedNavigation }) => {
  const actionInProgress = useAtomValue(fromAppState.actionInProgressState);
  // Key of the most recent blocked location that `onBlockedNavigation` took care of, so the dialog never opens for it
  const [handledLocationKey, setHandledLocationKey] = useState<string | null>(null);

  const onBlockedNavigationRef = useRef(onBlockedNavigation);
  useEffect(() => {
    onBlockedNavigationRef.current = onBlockedNavigation;
  }, [onBlockedNavigation]);

  const shouldBlock = useCallback<BlockerFunction>(
    ({ currentLocation, nextLocation }) => {
      if (!actionInProgress || currentLocation.pathname === nextLocation.pathname) {
        return false;
      }
      // Runs before the router publishes the blocked state, so the handled key is set before the dialog could render
      const handled = onBlockedNavigationRef.current?.(nextLocation) ?? false;
      setHandledLocationKey(handled ? nextLocation.key : null);
      return true;
    },
    [actionInProgress],
  );

  const blocker = useBlocker(shouldBlock);
  const isBlocked = blocker.state === 'blocked';
  const isHandled = isBlocked && blocker.location.key === handledLocationKey;

  // Cancel the navigation when the app handled it, or when the action finished while the prompt was open - in that
  // case the results the user was waiting for are now on screen, so staying is safer than silently leaving
  useEffect(() => {
    if (isBlocked && (isHandled || !actionInProgress)) {
      blocker.reset?.();
    }
  }, [blocker, isBlocked, isHandled, actionInProgress]);

  return (
    <ConfirmationDialog
      isOpen={isBlocked && !isHandled && actionInProgress}
      header="Leave this page?"
      cancelText="Stay"
      confirmText="Leave"
      onCancel={() => blocker.reset?.()}
      onConfirm={() => blocker.proceed?.()}
    >
      <p className="slds-p-around_medium">
        An operation is still in progress. If you leave this page it may be interrupted and its results may be lost.
      </p>
    </ConfirmationDialog>
  );
};

export default NavigationBlocker;
