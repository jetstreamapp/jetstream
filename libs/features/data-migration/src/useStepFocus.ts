import { useCallback, useEffect, useRef, type RefObject } from 'react';

/** A dialog that closes hands focus back to what opened it within a few frames, which goes first */
const DIALOG_SETTLE_MS = 100;

const isFocusLost = () => !document.activeElement || document.activeElement === document.body;

/**
 * Moves focus to the heading of a step when the step opens, and on request when the control that had it is gone or
 * disabled. Focus that is somewhere else is never taken away.
 */
export function useStepFocus() {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const focusWhenLost = useCallback((preferred?: RefObject<HTMLElement | null>) => {
    clearTimeout(timeout.current);
    timeout.current = setTimeout(() => {
      if (document.querySelector('[aria-modal="true"]')) {
        return;
      }
      for (const element of [preferred?.current, headingRef.current]) {
        if (isFocusLost()) {
          element?.focus({ preventScroll: true });
        }
      }
    }, DIALOG_SETTLE_MS);
  }, []);

  useEffect(() => {
    focusWhenLost();
    return () => clearTimeout(timeout.current);
  }, [focusWhenLost]);

  return { headingRef, focusWhenLost };
}
