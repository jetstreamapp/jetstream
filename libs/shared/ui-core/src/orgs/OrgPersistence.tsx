import { logger } from '@jetstream/shared/client-logger';
import { setItemInLocalStorage, setItemInSessionStorage } from '@jetstream/shared/ui-utils';
import {
  ActiveOrgGroupState,
  orgGroupsResolvedState,
  selectedOrgIdState,
  selectedOrgStateWithoutPlaceholder,
  STORAGE_KEYS,
} from '@jetstream/ui/app-state';
import { useAtom, useAtomValue } from 'jotai';
import { FunctionComponent, useEffect } from 'react';

export const OrgPersistence: FunctionComponent = () => {
  const [selectedOrgId] = useAtom(selectedOrgIdState);
  const selectedOrg = useAtomValue(selectedOrgStateWithoutPlaceholder);
  const orgGroups = useAtomValue(orgGroupsResolvedState);
  const [activeOrgGroupId, setActiveOrgGroup] = useAtom(ActiveOrgGroupState);

  useEffect(() => {
    try {
      if (selectedOrgId) {
        const orgId = btoa(selectedOrgId);
        setItemInSessionStorage(STORAGE_KEYS.SELECTED_ORG_STORAGE_KEY, orgId);
        setItemInLocalStorage(STORAGE_KEYS.SELECTED_ORG_STORAGE_KEY, orgId);
      } else {
        // Remember an explicit deselection for this tab, otherwise a reload restores the previous org and the group sync
        // below switches the group back to it. Local storage keeps the last org so new tabs still open with one selected.
        setItemInSessionStorage(STORAGE_KEYS.SELECTED_ORG_STORAGE_KEY, '');
      }
    } catch (ex) {
      logger.error('Error persisting selected org ID', { error: ex, selectedOrgId });
    }
  }, [selectedOrgId]);

  /**
   * Keep the active org group consistent with the selected org.
   *
   * The org switcher only lists orgs in the active group, so a mismatch leaves an org selected (and in use) while the
   * header shows "Select an Org". The org and group are persisted independently (session storage falling back to local
   * storage, shared across tabs), and orgs can be moved between groups or groups deleted elsewhere, so they can drift.
   * - When an org is selected, its group wins (even one this tab has not loaded): the org is what the app is actually using.
   * - With no selected org, only clear a group that no longer exists (it would otherwise filter out every org).
   */
  useEffect(() => {
    // `orgGroups` is undefined until the fetch resolves - skip until then so we don't reset during loading
    if (!orgGroups) {
      return;
    }
    const currentGroupId = activeOrgGroupId || null;

    if (selectedOrg) {
      // Not checked against `orgGroups`: the org list filters on this exact field, so it keeps the selected org listed
      // even when the group list is stale or failed to load (it is `[]` on error).
      const expectedGroupId = selectedOrg.jetstreamOrganizationId || null;
      if (currentGroupId !== expectedGroupId) {
        logger.warn('Syncing active org group with selected org', { activeOrgGroupId, expectedGroupId });
        setActiveOrgGroup(expectedGroupId);
      }
      return;
    }

    if (currentGroupId && !orgGroups.some(({ id }) => id === currentGroupId)) {
      logger.warn('Resetting invalid selected org group', { activeOrgGroupId });
      setActiveOrgGroup(null);
    }
  }, [orgGroups, selectedOrg, activeOrgGroupId, setActiveOrgGroup]);

  return null;
};
