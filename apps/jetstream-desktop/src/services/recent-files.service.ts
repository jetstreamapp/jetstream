import { createHash } from 'node:crypto';
import { clearRecentDocuments } from '../utils/utils';
import { getAppData, setAppData } from './persistence.service';

/**
 * The Recent Files menu is backed by the OS recent-documents list, which belongs to the OS profile rather than to a
 * Jetstream account. On a shared profile the next account to sign in would see (and could open or reveal) the previous
 * account's exports.
 *
 * Entries cannot be attributed to an account, so the list is instead tied to the one account that last signed in:
 * a direct account switch clears the list, as does signing out. Re-verifying the current account preserves it. An
 * install that predates this has no recorded owner, so its existing list is kept and adopted by the next sign-in
 * rather than wiped for everyone on upgrade.
 */
export function scopeRecentFilesToUser(userId: string): void {
  const owner = createHash('sha256').update(userId).digest('hex');
  const appData = getAppData();
  if (appData.recentFilesOwner === owner) {
    return;
  }
  setAppData({ ...appData, recentFilesOwner: owner });
  if (appData.recentFilesOwner) {
    clearRecentDocuments();
  }
}
