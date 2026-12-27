import { OrgAlignmentRunSummaryCounts, OrgAlignmentSavedComparison } from '@jetstream/types';
import { LocalOnlyTables, getDexieDb, wrapApiWithReopenOnDatabaseClosed } from './ui-db';

/** Cap on locally stored Org Alignment comparison definitions per user */
export const ORG_ALIGNMENT_MAX_SAVED_COMPARISONS = 100;

export const orgAlignmentDb = {
  // Pure uuid generation, no db access — kept outside the wrapper, which only wraps async fns
  generateKey,
  ...wrapApiWithReopenOnDatabaseClosed({
    getAll,
    save,
    deleteComparison,
    recordRunSummary,
  }),
};

function generateKey(): OrgAlignmentSavedComparison['key'] {
  return `${LocalOnlyTables.org_alignment_comparisons.keyPrefix}_${globalThis.crypto.randomUUID()}`;
}

/** All saved Org Alignment comparisons, most recently updated first */
async function getAll(): Promise<OrgAlignmentSavedComparison[]> {
  return await getDexieDb().org_alignment_comparisons.orderBy('updatedAt').reverse().toArray();
}

/** Save or update a comparison definition. Nothing is removed to make room for a new one, the user decides what to delete. */
async function save(comparison: OrgAlignmentSavedComparison): Promise<OrgAlignmentSavedComparison> {
  const dexieDb = getDexieDb();
  const table = dexieDb.org_alignment_comparisons;
  await dexieDb.transaction('rw', table, async () => {
    const isExisting = Boolean(await table.get(comparison.key));
    if (!isExisting && (await table.count()) >= ORG_ALIGNMENT_MAX_SAVED_COMPARISONS) {
      throw new Error(`Up to ${ORG_ALIGNMENT_MAX_SAVED_COMPARISONS} comparisons can be saved. Delete one you no longer need first.`);
    }
    await table.put(comparison);
  });
  return comparison;
}

async function deleteComparison(key: string): Promise<void> {
  await getDexieDb().org_alignment_comparisons.delete(key);
}

/** Update the last-run timestamp and drift counts on a saved comparison without overwriting its config */
async function recordRunSummary(
  key: string,
  summary: OrgAlignmentRunSummaryCounts,
  ranAt: Date = new Date(),
): Promise<OrgAlignmentSavedComparison | undefined> {
  const dexieDb = getDexieDb();
  const table = dexieDb.org_alignment_comparisons;
  let updated: OrgAlignmentSavedComparison | undefined;
  await dexieDb.transaction('rw', table, async () => {
    const existing = await table.get(key);
    if (!existing) {
      return;
    }
    updated = {
      ...existing,
      lastRunAt: ranAt,
      lastRunSummary: summary,
      updatedAt: ranAt,
    };
    await table.put(updated);
  });
  return updated;
}
