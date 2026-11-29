import { logger } from '@jetstream/shared/client-logger';
import { SelectionItemType, SelectionSetItem } from '@jetstream/types';
import { hasDexieDb, selectionSetDb } from '@jetstream/ui/db';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

/** How long the selection must stay unchanged before it is recorded */
export const RECENT_SELECTION_CAPTURE_DELAY_MS = 2_000;

function getIdsSignature(ids: string[]) {
  return [...ids].sort().join('\n');
}

/**
 * Keeps a list's current selection in its "recent selections" row, so it can be recovered after a refresh or
 * navigation. Each mounted list owns one session row that evolves with the selection rather than adding a row
 * per change.
 *
 * The selection a list mounts with is not recorded - many pages restore it from state - only what the user
 * changes after that. A pending capture is written when the list unmounts, so leaving the page right after
 * picking items does not lose them.
 */
export function useRecentSelectionCapture({
  itemType,
  surface,
  orgUniqueId,
  selectedIds,
  getSelectedPortableItems,
  disabled,
}: {
  itemType: SelectionItemType;
  surface: string;
  orgUniqueId: string;
  selectedIds: string[];
  /** Read when the capture runs, so it sees the list as it is then */
  getSelectedPortableItems: () => SelectionSetItem[];
  disabled?: boolean;
}) {
  const sessionKeyRef = useRef(selectionSetDb.generateRecentKey());
  const baselineSignatureRef = useRef<string | null>(getIdsSignature(selectedIds));
  const pendingCaptureRef = useRef<(() => void) | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const getSelectedPortableItemsRef = useRef(getSelectedPortableItems);
  useLayoutEffect(() => {
    getSelectedPortableItemsRef.current = getSelectedPortableItems;
  });

  const signature = getIdsSignature(selectedIds);

  const flush = useCallback(() => {
    window.clearTimeout(timerRef.current);
    const pendingCapture = pendingCaptureRef.current;
    pendingCaptureRef.current = null;
    pendingCapture?.();
  }, []);

  /** Start a new session row - after a set is applied, and when the org changes */
  const startNewSession = useCallback(
    (baselineIds: string[] | null) => {
      flush();
      sessionKeyRef.current = selectionSetDb.generateRecentKey();
      baselineSignatureRef.current = baselineIds ? getIdsSignature(baselineIds) : null;
    },
    [flush],
  );

  const previousOrgRef = useRef(orgUniqueId);
  useEffect(() => {
    if (previousOrgRef.current !== orgUniqueId) {
      previousOrgRef.current = orgUniqueId;
      startNewSession(selectedIds);
    }
    // Only an org change starts a session here; selectedIds is read as the new baseline
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgUniqueId, startNewSession]);

  useEffect(() => {
    if (disabled) {
      return;
    }
    if (baselineSignatureRef.current !== null) {
      if (baselineSignatureRef.current === signature) {
        return;
      }
      // The first user change - from now on every change is recorded, including a return to the starting point
      baselineSignatureRef.current = null;
    }
    const sessionKey = sessionKeyRef.current;
    pendingCaptureRef.current = () => {
      if (!hasDexieDb()) {
        return;
      }
      selectionSetDb
        .captureRecent({ sessionKey, itemType, surface, org: orgUniqueId, items: getSelectedPortableItemsRef.current() })
        .catch((ex) => logger.warn('[SELECTION SETS] Unable to record recent selection', ex));
    };
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(flush, RECENT_SELECTION_CAPTURE_DELAY_MS);
  }, [disabled, flush, itemType, orgUniqueId, signature, surface]);

  useEffect(() => flush, [flush]);

  return { startNewSession };
}
