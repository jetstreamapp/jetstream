import { css } from '@emotion/react';

/**
 * Spacing between toolbar items is owned by the container (`gap`) instead of the SLDS adjacent-sibling margins
 * (`.slds-button + .slds-button`), which silently stop applying as soon as a button is wrapped in a Tooltip,
 * Popover or any other element. The sibling margins are cancelled so directly adjacent buttons are not double spaced.
 *
 * Do not add margin utility classes to toolbar buttons, the gap already spaces them.
 */
export const toolbarItemSpacingStyles = css`
  gap: 0.25rem;

  &&& > .slds-button,
  &&& > .slds-button-group,
  &&& > .slds-button-group-list {
    margin-left: 0;
  }

  /* Labels never wrap, a toolbar that runs out of room moves its actions to the next row instead */
  .slds-button {
    white-space: nowrap;
  }
`;
