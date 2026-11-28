/**
 * Compact header button that opens <TraceFlagsModal />.
 *
 * Wiring (in DebugLogViewer):
 *   const traceFlagsState = useTraceFlags(selectedOrg);
 *   <DebugLogViewerTraceButton
 *     org={selectedOrg}
 *     activeCount={traceFlagsState.activeCount}
 *     currentUserExpiration={traceFlagsState.currentUserExpiration}
 *     onClick={() => setTraceFlagsModalOpen(true)}
 *   />
 *   {traceFlagsModalOpen && selectedOrg && (
 *     <TraceFlagsModal org={selectedOrg} traceFlagsState={traceFlagsState} onClose={...} onTraceFlagSaved={...} />
 *   )}
 * Passing the same hook result to the modal keeps the count on this button in sync with changes made in the modal.
 */
import { css } from '@emotion/react';
import type { SalesforceOrgUi } from '@jetstream/types';
import { ariaDisabledButtonProps, Icon, Tooltip } from '@jetstream/ui';
import { format } from 'date-fns/format';
import { FunctionComponent } from 'react';
import { formatTraceFlagExpiration } from './trace-flag.utils';

export interface DebugLogViewerTraceButtonProps {
  org: SalesforceOrgUi | null | undefined;
  activeCount: number;
  /** Latest expiration of the current user's own active trace flag, null when not being traced */
  currentUserExpiration: Date | null;
  loading?: boolean;
  onClick: () => void;
}

const badgeCss = css`
  margin-left: 0.5rem;
`;

function getTooltipContent(org: DebugLogViewerTraceButtonProps['org'], currentUserExpiration: Date | null) {
  if (!org) {
    return 'Select an org to manage trace flags';
  }
  if (!currentUserExpiration) {
    return 'You are not currently being traced. Click to manage trace flags for any user.';
  }
  return `You are being traced until ${format(currentUserExpiration, 'p')} (${formatTraceFlagExpiration(
    currentUserExpiration.toISOString(),
  )}). Click to manage trace flags for any user.`;
}

export const DebugLogViewerTraceButton: FunctionComponent<DebugLogViewerTraceButtonProps> = ({
  org,
  activeCount,
  currentUserExpiration,
  loading,
  onClick,
}) => {
  const disabled = !org;
  return (
    <Tooltip content={getTooltipContent(org, currentUserExpiration)}>
      <button type="button" className="slds-button slds-button_neutral" {...ariaDisabledButtonProps(disabled, onClick)}>
        <Icon type="utility" icon="clock" className="slds-button__icon slds-button__icon_left" omitContainer />
        Trace Flags
        {!disabled && (
          <>
            <span className={activeCount > 0 ? 'slds-badge slds-badge_inverse' : 'slds-badge'} css={badgeCss} aria-hidden="true">
              {loading && !activeCount ? '…' : activeCount}
            </span>
            <span className="slds-assistive-text">{`, ${activeCount} active`}</span>
          </>
        )}
      </button>
    </Tooltip>
  );
};

export default DebugLogViewerTraceButton;
