import { fetchListMetadataForType } from '@jetstream/connected-ui';
import { logger } from '@jetstream/shared/client-logger';
import { getErrorMessage, splitArrayToMaxSize } from '@jetstream/shared/utils';
import { ListMetadataResult, SalesforceOrgUi } from '@jetstream/types';
import { useCallback, useEffect, useRef, useState } from 'react';
import { OrgAlignmentComponentItem } from './orgAlignmentTypes';
import { getComponentKey, getNormalizedListItemName } from './orgAlignmentUtils';

const CONCURRENT_TYPES = 3;

/** What the target org has for each checked component by component key, null for a component it does not have */
export type DeployTargetItems = ReadonlyMap<string, ListMetadataResult | null>;

/** What an org has for each of the components right now. Throws when one of the types cannot be listed. */
export async function fetchCurrentItems(
  org: SalesforceOrgUi,
  components: Pick<OrgAlignmentComponentItem, 'key' | 'type'>[],
  folderTypes: ReadonlySet<string>,
  isCanceled: () => boolean = () => false,
): Promise<DeployTargetItems> {
  const listedItemsByKey = new Map<string, ListMetadataResult>();
  const metadataTypes = Array.from(new Set(components.map(({ type }) => type)));
  for (const typesToList of splitArrayToMaxSize(metadataTypes, CONCURRENT_TYPES)) {
    if (isCanceled()) {
      break;
    }
    const results = await Promise.all(
      typesToList.map((type) => fetchListMetadataForType(org, { type, inFolder: folderTypes.has(type) }, { skipRequestCache: true })),
    );
    results.forEach(({ error, items }, i) => {
      if (error) {
        throw new Error(`${typesToList[i]}: ${error}`);
      }
      items.forEach((item) => {
        const key = getComponentKey(typesToList[i], getNormalizedListItemName(item));
        // The first one counts when a name is listed twice, the same as in the comparison
        if (!listedItemsByKey.has(key)) {
          listedItemsByKey.set(key, item);
        }
      });
    });
  }
  return new Map(components.map(({ key }) => [key, listedItemsByKey.get(key) ?? null]));
}

/**
 * Lists the components that are about to be deployed in the target org again. The comparison can be hours old, and
 * what will be overwritten (and has to be backed up) depends on what the target org has now.
 */
export function useDeployTargetCheck(deployTargetOrg: SalesforceOrgUi, folderTypes: ReadonlySet<string>) {
  const requestIdRef = useRef(0);
  const [targetItems, setTargetItems] = useState<DeployTargetItems | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      // Anything still in progress is ignored
      requestIdRef.current = -1;
    };
  }, []);

  /** Resolves with null when the target org could not be checked, or when a later check has taken over */
  const checkTarget = useCallback(
    async (components: Pick<OrgAlignmentComponentItem, 'key' | 'type'>[]): Promise<DeployTargetItems | null> => {
      const requestId = ++requestIdRef.current;
      setLoading(true);
      setErrorMessage(null);
      try {
        const checkedItems = await fetchCurrentItems(deployTargetOrg, components, folderTypes, () => requestIdRef.current !== requestId);
        if (requestIdRef.current !== requestId) {
          return null;
        }
        setTargetItems(checkedItems);
        return checkedItems;
      } catch (ex) {
        logger.warn('[ORG ALIGNMENT][TARGET CHECK][ERROR]', ex);
        if (requestIdRef.current === requestId) {
          setErrorMessage(getErrorMessage(ex));
        }
        return null;
      } finally {
        if (requestIdRef.current === requestId) {
          setLoading(false);
        }
      }
    },
    [deployTargetOrg, folderTypes],
  );

  /** Whatever is being checked no longer matters, e.g. because the user went back to change the selection */
  const cancelTargetCheck = useCallback(() => {
    requestIdRef.current += 1;
    setLoading(false);
  }, []);

  return { targetItems, targetCheckLoading: loading, targetCheckError: errorMessage, checkTarget, cancelTargetCheck };
}
