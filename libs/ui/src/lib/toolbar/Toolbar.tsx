import { css } from '@emotion/react';
import React, { FunctionComponent } from 'react';

export interface ToolbarProps {
  children?: React.ReactNode;
}

export const Toolbar: FunctionComponent<ToolbarProps> = ({ children }) => {
  return (
    <div
      className="slds-builder-toolbar"
      role="toolbar"
      aria-label="Page toolbar"
      css={css`
        flex-wrap: wrap;
        row-gap: 0.25rem;
      `}
    >
      {children}
    </div>
  );
};

export default Toolbar;
