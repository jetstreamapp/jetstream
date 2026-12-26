import { CachedMetadata, onCachedMetadataChanged, onUserReturned, recheckCachedMetadata } from '@jetstream/shared/data';
import { Maybe, SalesforceOrgUi } from '@jetstream/types';
import isEqual from 'lodash/isEqual';
import { useEffect, useRef } from 'react';

export interface UseCachedMetadataUpdatesOptions {
  org: Maybe<SalesforceOrgUi>;
  /** The metadata that is shown right now, nothing if it did not load yet */
  getMetadata: () => CachedMetadata[];
  /**
   * Any of the metadata changed in Salesforce, reading it again returns the new version. The user did not ask for this and
   * can be in the middle of something, so keep their work and do not show a loading indicator or an error.
   */
  onChanged: (metadata: CachedMetadata) => void;
}

/**
 * Keeps metadata that is already shown up to date with Salesforce.
 *
 * Reading cached metadata checks it for changes, this also checks what is shown without being read again: when a page that
 * keeps its data is opened again, and when the user returns to Jetstream from another tab or window.
 */
export function useCachedMetadataUpdates({ org, getMetadata, onChanged }: UseCachedMetadataUpdatesOptions) {
  const latestOptions = useRef({ org, getMetadata, onChanged });
  useEffect(() => {
    latestOptions.current = { org, getMetadata, onChanged };
  });

  const orgUniqueId = org?.uniqueId;

  useEffect(() => {
    if (!orgUniqueId) {
      return;
    }
    const recheck = () => {
      const { org, getMetadata } = latestOptions.current;
      if (org) {
        getMetadata().forEach((metadata) => recheckCachedMetadata(org, metadata));
      }
    };
    recheck();
    const stopListeningForReturn = onUserReturned(recheck);
    const stopListeningForChanges = onCachedMetadataChanged((change) => {
      const { getMetadata, onChanged } = latestOptions.current;
      if (change.orgUniqueId === orgUniqueId && getMetadata().some((metadata) => isEqual(metadata, change.metadata))) {
        onChanged(change.metadata);
      }
    });
    return () => {
      stopListeningForReturn();
      stopListeningForChanges();
    };
  }, [orgUniqueId]);
}
