import { logger } from '@jetstream/shared/client-logger';
import { SelectionItemType, SelectionSetItem, SelectionSetSurface } from '@jetstream/types';
import { hasDexieDb, selectionSetDb } from '@jetstream/ui/db';
import { useCallback, useEffect, useRef } from 'react';

function getIdsSignature(ids: string[]) {
  return [...ids].sort().join('\n');
}

/**
 * Keeps a list's selection in its "recent selections" row, so it can be recovered after a refresh or
 * navigation. Each mounted list owns one session row that evolves with the selection rather than adding a row
 * per change.
 *
 * Nothing is written while the user is still picking: the latest selection is held in memory and written when
 * the session ends - the list unmounts, the org changes, a saved set is applied - or when the tab is hidden or
 * closed, since a refresh never unmounts the list. So a recent never mirrors the selection still on screen.
 *
 * The selection a list mounts with is not recorded - many pages restore it from state - only what the user
 * changes after that.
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
  surface: SelectionSetSurface;
  orgUniqueId: string;
  selectedIds: string[];
  /** Read when a capture is scheduled, while the list still matches the selection */
  getSelectedPortableItems: () => SelectionSetItem[];
  disabled?: boolean;
}) {
  const sessionKeyRef = useRef(selectionSetDb.generateRecentKey());
  const baselineSignatureRef = useRef<string | null>(getIdsSignature(selectedIds));
  const pendingCaptureRef = useRef<(() => void) | null>(null);

  const signature = getIdsSignature(selectedIds);

  const flush = useCallback(() => {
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
    // Snapshot now - by the time the capture runs the list may be reloading or showing a different org
    const items = getSelectedPortableItems();
    pendingCaptureRef.current = () => {
      if (!hasDexieDb()) {
        return;
      }
      selectionSetDb
        .captureRecent({ sessionKey, itemType, surface, org: orgUniqueId, items })
        .catch((ex) => logger.warn('[SELECTION SETS] Unable to record recent selection', ex));
    };
    // getSelectedPortableItems is a new function every render; the selection signature is what drives a capture
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled, itemType, orgUniqueId, signature, surface]);

  useEffect(() => {
    // A refresh or closed tab never unmounts the list; visibilitychange is the last reliable point to write
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flush();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [flush]);

  return { startNewSession };
}
