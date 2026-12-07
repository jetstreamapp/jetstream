import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

interface HeaderActionsPortalProps {
  /** The element in the page header that hosts the step's actions */
  container: HTMLElement | null;
  children: ReactNode;
}

/** Each step owns its state, but its back/continue/submit buttons live in the page header like every other tool */
export const HeaderActionsPortal = ({ container, children }: HeaderActionsPortalProps) => {
  return container ? createPortal(children, container) : null;
};
