import { createContext, RefObject } from 'react';

/**
 * Overrides where a Popover sends focus when it closes. Used when a popover's own trigger is visually hidden
 * (e.g. a header action collapsed into an overflow menu) and therefore cannot take focus back.
 *
 * Popover clears this for its own content, so popovers nested inside the panel still return focus to their
 * own triggers.
 */
export const PopoverReturnFocusContext = createContext<RefObject<HTMLElement | null> | null>(null);
