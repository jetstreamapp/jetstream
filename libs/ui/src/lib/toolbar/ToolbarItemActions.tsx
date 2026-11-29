import React, { FunctionComponent } from 'react';
import { toolbarItemSpacingStyles } from './toolbar-spacing.styles';

export interface ToolbarItemActionsProps {
  children?: React.ReactNode;
}

export const ToolbarItemActions: FunctionComponent<ToolbarItemActionsProps> = ({ children }) => {
  return (
    <div className="slds-builder-toolbar__actions" role="group" aria-label="Actions" css={toolbarItemSpacingStyles}>
      {children}
    </div>
  );
};

export default ToolbarItemActions;
