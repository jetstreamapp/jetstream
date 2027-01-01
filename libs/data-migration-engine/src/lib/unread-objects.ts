import { getReferencePolicy } from './recipe';
import type { LedgerRun, MigrationRecipe } from './types';

/**
 * Objects that were added to the migration without their records being read. Reading an object that is brought along
 * leaves none of its records among the references, so what is still there was not read. Until then those lookups lead
 * to nothing. The records of a package were never read from an org, and are not missing.
 */
export function getUnreadObjects(
  recipe: MigrationRecipe,
  { extract }: Pick<LedgerRun, 'extract'>,
  /** The objects with references, as the ledger lists them */
  references: Record<string, unknown>,
): string[] {
  return extract.nodesDone?.length
    ? Object.keys(references).filter((sobject) => getReferencePolicy(recipe, sobject).mode === 'bringAlong')
    : [];
}
