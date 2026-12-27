import type { DropDownItem } from '@jetstream/types';
import { DropDown, type Icon } from '@jetstream/ui';
import type { ComponentProps } from 'react';

type IconName = ComponentProps<typeof Icon>['icon'];

export interface HeaderMoreMenuItem {
  id: string;
  label: string;
  icon?: IconName;
  disabled?: boolean;
  title?: string;
  onClick: () => void;
}

interface HeaderMoreMenuProps {
  items: HeaderMoreMenuItem[];
}

/** The header actions that are not part of the current step */
export const HeaderMoreMenu = ({ items }: HeaderMoreMenuProps) => {
  if (!items.length) {
    return null;
  }
  return (
    <DropDown
      testId="migration-more-menu"
      position="right"
      actionText="More actions"
      buttonClassName="slds-button slds-button_neutral"
      buttonContent="More"
      items={items.map(({ id, label, icon, disabled, title }): DropDownItem => ({
        id,
        value: label,
        icon: icon ? { type: 'utility', icon } : undefined,
        disabled,
        title,
      }))}
      onSelected={(id) => items.find((item) => item.id === id)?.onClick()}
    />
  );
};
