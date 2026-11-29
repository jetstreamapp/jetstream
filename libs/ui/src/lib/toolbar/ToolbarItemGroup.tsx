import React, { FunctionComponent } from 'react';
import { toolbarItemSpacingStyles } from './toolbar-spacing.styles';

export interface ToolbarItemGroupProps extends React.ClassAttributes<HTMLDivElement> {
  children?: React.ReactNode;
}

export const ToolbarItemGroup: FunctionComponent<ToolbarItemGroupProps> = ({ children, ...props }) => {
  return (
    <div className="slds-builder-toolbar__item-group" css={toolbarItemSpacingStyles} {...props}>
      {children}
    </div>
  );
};

export default ToolbarItemGroup;
