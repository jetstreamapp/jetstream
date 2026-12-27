import { css } from '@emotion/react';
import { Fragment, FunctionComponent } from 'react';
import type { PermissionChangeDirection } from './utils/permission-comparison-types';

export interface PermissionChangeTextProps {
  /** e.g. `Grant Edit · Revoke View All` */
  changeDisplay: string;
  direction: PermissionChangeDirection | null;
}

const PART_SEPARATOR = ' · ';

/** What applying a row does, with the part that takes access away standing out. Wraps, so that part is never cut off. */
export const PermissionChangeText: FunctionComponent<PermissionChangeTextProps> = ({ changeDisplay, direction }) => {
  const parts = changeDisplay.split(PART_SEPARATOR);
  return (
    <div
      title={changeDisplay || undefined}
      css={css`
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        line-height: normal;
        overflow: hidden;
      `}
    >
      {parts.map((part, i) => {
        // What is granted always comes first when a change does both
        const isRevoke = direction === 'revoke' || (direction === 'mixed' && i > 0);
        return (
          <Fragment key={part}>
            {i > 0 && PART_SEPARATOR}
            {isRevoke ? <strong className="slds-text-color_error">{part}</strong> : part}
          </Fragment>
        );
      })}
    </div>
  );
};
