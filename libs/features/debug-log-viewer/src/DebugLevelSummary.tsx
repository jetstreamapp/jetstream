import { css } from '@emotion/react';
import type { DebugLevel } from '@jetstream/types';
import { Fragment } from 'react';
import { getDebugLevelSummaryParts } from './trace-flag.utils';

const labelCss = css`
  font-weight: 600;
`;

/** e.x. "**Apex Code:** FINEST | **Database:** FINEST | **Workflow:** FINE" */
export function DebugLevelSummary({ debugLevel }: { debugLevel: Partial<DebugLevel> }) {
  return (
    <>
      {getDebugLevelSummaryParts(debugLevel).map(({ category, label, level }, i) => (
        <Fragment key={category}>
          {i > 0 && ' | '}
          <span css={labelCss}>{label}:</span> {level}
        </Fragment>
      ))}
    </>
  );
}
