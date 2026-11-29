import { css } from '@emotion/react';

/**
 * Outer layout for a modal footer with content on both sides (e.g. a status or secondary action on the left and the
 * action buttons on the right). When the modal is too narrow the right side moves to its own row instead of
 * squeezing the buttons until their labels wrap.
 */
export const modalFooterSplitStyles = css`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
`;

/**
 * A row of modal footer buttons. Spacing is owned by the container (`gap`) rather than the SLDS
 * `.slds-button + .slds-button` margin, which stops applying as soon as a button is wrapped in a Tooltip or Popover.
 * Do not add margin utility classes to the buttons, the gap already spaces them.
 */
export const modalFooterButtonRowStyles = css`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-left: auto;

  &&& > .slds-button,
  &&& > .slds-button-group {
    margin-left: 0;
  }

  .slds-button {
    white-space: nowrap;
  }
`;
