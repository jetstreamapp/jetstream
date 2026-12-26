import { PermissionableSobjects, getPermissionableSobjects } from '@jetstream/feature/analysis-shared';
import { useCachedMetadataUpdates } from '@jetstream/shared/ui-utils';
import { SalesforceOrgUi } from '@jetstream/types';
import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Loads the set of objects that can have permissions assigned in the selected org.
 *
 * `permissionableSobjects` is `null` when the allow-list could not be determined, which callers treat
 * as "fall back to the heuristic filter" rather than "no objects". `loading` stays `true` until the
 * fetch for the current org settles, so the object list is never populated with a stale filter.
 */
export function usePermissionableSobjects(selectedOrg: SalesforceOrgUi) {
  const isMounted = useRef(true);
  const [refreshCount, setRefreshCount] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; permissionableSobjects: PermissionableSobjects | null } | null>(null);

  const orgUniqueId = selectedOrg?.uniqueId || null;
  // Changing the key marks the current results stale without a synchronous state update
  const key = `${orgUniqueId}:${refreshCount}`;

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  useEffect(() => {
    let canceled = false;
    const results = orgUniqueId ? getPermissionableSobjects(selectedOrg) : Promise.resolve(null);
    results.then((permissionableSobjects) => {
      if (!canceled && isMounted.current) {
        setLoaded({ key, permissionableSobjects });
      }
    });
    return () => {
      canceled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const isLoaded = loaded?.key === key;
  const refresh = useCallback(() => setRefreshCount((count) => count + 1), []);

  // A new object is not in the allow-list yet, so it would be missing from the object list
  useCachedMetadataUpdates({
    org: selectedOrg,
    getMetadata: () => (isLoaded ? [{ type: 'describeGlobal', isTooling: false }] : []),
    onChanged: refresh,
  });

  return {
    permissionableSobjects: isLoaded ? loaded.permissionableSobjects : null,
    loading: !isLoaded,
    refresh,
  };
}
