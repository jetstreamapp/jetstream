/**
 * Dispatches a GitHub Actions workflow and identifies the exact run that dispatch created, so a release
 * script only ever approves its own run.
 */
import { $ } from 'zx';

/**
 * Dispatches through the REST API with `return_run_details` so GitHub returns the run this dispatch created.
 * Picking the run out of a run listing could select a concurrent dispatch with different inputs.
 *
 * @returns {Promise<string | null>} the run id, or null if GitHub accepted the dispatch without returning one
 */
export async function dispatchWorkflow({ repo, workflow, ref, inputs }) {
  const request = JSON.stringify({ ref, inputs, return_run_details: true });
  const response = (
    await $({ input: request })`gh api --method POST repos/${repo}/actions/workflows/${workflow}/dispatches --input -`.quiet()
  ).stdout.trim();
  const runId = response ? JSON.parse(response).workflow_run_id : null;
  return runId ? String(runId) : null;
}

/**
 * Compares a run (as returned by the REST API) with what the operator confirmed.
 *
 * @returns {string[]} the reasons the run must not be approved; empty when it matches
 */
export function getRunMismatches(run, { actorLogin, headSha }) {
  return [
    run.event !== 'workflow_dispatch' && `event is ${run.event}`,
    run.actor?.login !== actorLogin && `dispatched by ${run.actor?.login}`,
    run.head_sha !== headSha && `commit is ${run.head_sha?.slice(0, 12)}, expected ${headSha.slice(0, 12)}`,
  ].filter(Boolean);
}
