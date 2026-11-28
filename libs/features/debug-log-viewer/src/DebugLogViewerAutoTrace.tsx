import { useSetTraceFlag } from '@jetstream/connected-ui';
import type { SalesforceOrgUi } from '@jetstream/types';
import { FunctionComponent, useEffect } from 'react';

export interface DebugLogViewerAutoTraceProps {
  org: SalesforceOrgUi;
  /** Called after the current user's trace flag is created or extended, so trace flag state can be reloaded */
  onTraceFlagChange: () => void;
}

/**
 * Renders nothing - subscribes the current user to debug logs while the page is open by creating their trace flag
 * (or restarting an expired one) and extending it before it expires.
 */
export const DebugLogViewerAutoTrace: FunctionComponent<DebugLogViewerAutoTraceProps> = ({ org, onTraceFlagChange }) => {
  const { expirationDate } = useSetTraceFlag(org);

  useEffect(() => {
    if (expirationDate) {
      onTraceFlagChange();
    }
    // Only a new expiration means the trace flag changed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expirationDate]);

  return null;
};

export default DebugLogViewerAutoTrace;
