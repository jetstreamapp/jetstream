import type { LedgerRun, MigrationController, MigrationRecipe } from '@jetstream/data-migration-engine';
import { hasWrittenRecords, normalizeRecipe } from '@jetstream/data-migration-engine';
import isEqual from 'lodash/isEqual';
import { deleteRun, getRunSummary, openRun, patchRunSummary, type MigrationRunSummary } from './migration-registry';
import type { MigrationRunDb } from './migration-run-db';
import { withRunLock } from './run-lock';

/**
 * Editing the selection makes a new migration that takes over what it can from the one that was edited. That one is
 * kept until the new one has read everything, so nothing is lost when reading is interrupted or fails.
 */

type Orgs = Pick<MigrationRunSummary, 'sourceOrgUniqueId' | 'targetOrgUniqueId'>;

export const hasStartedWriting = ({ phase }: Pick<LedgerRun, 'phase'>) =>
  phase === 'loading' || phase === 'loaded' || phase === 'undoing' || phase === 'undone';

/** Undefined when the migration, or its data, is not on this device. Opening it anyway would leave an empty database behind. */
async function withRunDb<T>(runId: string, work: (db: MigrationRunDb, run: LedgerRun) => Promise<T>): Promise<T | undefined> {
  if (!(await getRunSummary(runId))) {
    return undefined;
  }
  const db = openRun(runId);
  try {
    const run = await db.findRun();
    return run && (await work(db, run));
  } finally {
    db.close();
  }
}

/** Another tab can have written since the selection was opened, and what undo needs is stored with the run */
async function assertUnwritten(runId: string) {
  const db = openRun(runId);
  try {
    const run = await db.findRun();
    // The phase alone does not tell: what was sent and written is what undo goes by
    if ((run && hasStartedWriting(run)) || (await hasWrittenRecords(db))) {
      throw new Error('It has already written records.');
    }
  } finally {
    db.close();
  }
}

/**
 * Deletes a migration, and the ones that were replaced before it and not deleted yet. Any that has written records
 * stays, which is thrown once the others are gone.
 */
export async function deleteUnwrittenRun(runId: string) {
  if (!(await getRunSummary(runId))) {
    return;
  }
  const run = await withRunDb(runId, async (_db, stored) => stored);
  let error: unknown = null;
  // One that did not take over yet leaves the migration it was going to replace to somebody else
  if (run?.replaces && run.carriedOver) {
    // First, because this migration is the only one that knows of it
    await deleteUnwrittenRun(run.replaces.runId).catch((ex) => (error = ex));
  }
  await deleteRun(runId, () => assertUnwritten(runId));
  if (error) {
    throw error;
  }
}

/**
 * The migration the new one takes over from. One that did not finish reading has not taken over the choices of the
 * migration it was going to replace, so that one is used again.
 */
export async function findRunToReplace(runId: string, readsAgain = false): Promise<NonNullable<LedgerRun['replaces']>> {
  const run = await withRunDb(runId, async (_db, stored) => stored).catch(() => undefined);
  const unfinished = run?.carriedOver ? undefined : run?.replaces;
  if (unfinished && (await getRunSummary(unfinished.runId))) {
    return { runId: unfinished.runId, readsAgain: readsAgain || !!unfinished.readsAgain };
  }
  return { runId, readsAgain };
}

const withoutName = ({ name: _name, description: _description, ...recipe }: MigrationRecipe) => JSON.parse(JSON.stringify(recipe));

/** Saves the name when it is all that was edited. False when the records have to be selected again. */
export async function saveNameOnly(runId: string, recipe: MigrationRecipe, orgs: Orgs): Promise<boolean> {
  const summary = await getRunSummary(runId);
  if (summary?.sourceOrgUniqueId !== orgs.sourceOrgUniqueId || summary.targetOrgUniqueId !== orgs.targetOrgUniqueId) {
    return false;
  }
  const edited = normalizeRecipe(recipe);
  const outcome = await withRunLock(runId, () =>
    withRunDb(runId, async (db, run) => {
      if (hasStartedWriting(run) || !isEqual(withoutName(normalizeRecipe(run.recipe)), withoutName(edited))) {
        return false;
      }
      if (run.recipe.name !== edited.name) {
        await db.updateRecipe((current) => ({ ...current, name: edited.name }));
        await patchRunSummary(runId, { name: edited.name });
      }
      return true;
    }),
  );
  return outcome.acquired && !!outcome.result;
}

/** Reads the records of a migration, with what the migration it replaces has already. That one is locked meanwhile. */
export async function readRecords(controller: MigrationController): Promise<void> {
  const { replaces, carriedOver } = await controller.ledger.getRun();
  if (!replaces || carriedOver) {
    await controller.extract();
    return;
  }
  const outcome = await withRunLock(replaces.runId, async () => {
    const wasFound = await withRunDb(replaces.runId, async (db) => {
      await controller.extract({ previous: { ledger: db, staging: db } });
      return true;
    });
    if (!wasFound) {
      await controller.extract();
    }
  });
  if (!outcome.acquired) {
    throw new Error('The previous version of this migration is running in another tab or window. Stop it there, then continue.');
  }
}

/** Deletes the replaced migration once everything was taken over. Resolves to why it was kept, if it was. */
export async function deleteReplacedRun(db: Pick<MigrationRunDb, 'getRun' | 'patchRun'>): Promise<unknown> {
  const { replaces, carriedOver } = await db.getRun();
  if (!replaces || !carriedOver) {
    return null;
  }
  const error = await deleteUnwrittenRun(replaces.runId).then(
    () => null,
    (ex: unknown) => ex,
  );
  await db.patchRun({ replaces: undefined });
  return error;
}
