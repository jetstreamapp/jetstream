import { FINAL_LOOKUP_CODES } from './batches';
import type { EngineContext } from './context';
import { getMatchPlanPatch, hasMatchPlanChanged } from './match-plan';
import { getMatchPlanKey, getObjectSettings } from './recipe';

/**
 * Whether another start could write anything, whatever it takes to get there: records that were not written, lookups
 * that were not set, and records that were skipped or wait for a decision and that other match settings look at again. When in doubt there is, because
 * without anything left the user is not asked to review again.
 */
export async function hasWorkLeft({ ledger, recipe, plan }: Pick<EngineContext, 'ledger' | 'recipe' | 'plan'>): Promise<boolean> {
  const run = await ledger.getRun();
  if (run.phase === 'loading' || (await ledger.countRecords({ states: ['pending', 'failed', 'blocked'] }))) {
    return true;
  }
  let hasWork = false;
  await ledger.iterateRecords({ states: ['created', 'updated', 'unchanged'], hasPendingPatch: true }, async (rows) => {
    hasWork ||= rows.some(({ patchError }) => !FINAL_LOOKUP_CODES.has(patchError?.code ?? ''));
  });
  for (const sobject of hasWork ? [] : plan.order) {
    const planKey = getMatchPlanKey(getObjectSettings(recipe, sobject));
    const hasChanged = hasMatchPlanChanged(run, sobject, planKey);
    hasWork ||= hasChanged && (await ledger.countRecords({ sobject, states: ['needsDecision'] })) > 0;
    await ledger.iterateRecords({ sobject, states: ['skipped'] }, async (rows) => {
      hasWork ||= rows.some((row) => getMatchPlanPatch(row, planKey, hasChanged)?.state === 'pending');
    });
  }
  return hasWork;
}
