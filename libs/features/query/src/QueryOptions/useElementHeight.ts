import throttle from 'lodash/throttle';
import { useCallback, useState } from 'react';

const RESIZE_THROTTLE_MS = 50;

/** Tracks the content height of the element that `ref` is attached to. Undefined until it is first measured. */
export function useElementHeight() {
  const [height, setHeight] = useState<number>();

  const ref = useCallback((element: HTMLElement | null) => {
    if (!element) {
      return;
    }
    const updateHeight = throttle(([entry]: ResizeObserverEntry[]) => setHeight(entry.contentRect.height), RESIZE_THROTTLE_MS);
    const resizeObserver = new ResizeObserver(updateHeight);
    resizeObserver.observe(element);
    return () => {
      resizeObserver.disconnect();
      updateHeight.cancel();
    };
  }, []);

  return { height, ref };
}
