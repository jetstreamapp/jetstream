import type { LedgerRecord, LedgerRun } from './types';

/** Whether the matching settings of an object differ from those its records were settled under */
export const hasMatchPlanChanged = ({ matchPlans }: Pick<LedgerRun, 'matchPlans'>, sobject: string, planKey: string): boolean =>
  !!matchPlans?.[sobject] && matchPlans[sobject] !== planKey;

/**
 * What a change of the matching settings does to a record: a choice the user made for it is void, and one that was
 * skipped is looked at again. Null when nothing changes. Whoever predicts what will be written has to ask this too.
 */
export function getMatchPlanPatch(
  { state, decision, decisionPlan, decisionIsOutcome, isSkippedBefore }: LedgerRecord,
  planKey: string,
  hasChanged: boolean,
): Partial<LedgerRecord> | null {
  const requeued: Partial<LedgerRecord> = state === 'skipped' ? { state: 'pending', error: undefined } : {};
  if (isSkippedBefore) {
    return state === 'skipped' && decisionPlan !== planKey
      ? { ...requeued, isSkippedBefore: undefined, decisionPlan: undefined, candidateTargetIds: undefined }
      : null;
  }
  if (decision) {
    const isVoid = !decisionIsOutcome && !!decisionPlan && decisionPlan !== planKey;
    return isVoid ? { decision: undefined, decisionPlan: undefined, ...requeued } : null;
  }
  return state === 'skipped' && hasChanged ? requeued : null;
}
