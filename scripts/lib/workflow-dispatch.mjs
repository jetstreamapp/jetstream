/**
 * Dispatches a GitHub Actions workflow and identifies the exact runs that belong to a release - the one the dispatch
 * created and the publish runs its tags triggered - so a release script only ever approves its own runs.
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

const RELEASE_TAG_QUERY = `
  query ($owner: String!, $name: String!, $tagRef: String!, $branchRef: String!) {
    repository(owner: $owner, name: $name) {
      tag: ref(qualifiedName: $tagRef) { target { oid ... on Tag { target { oid } } } }
      branch: ref(qualifiedName: $branchRef) { name }
    }
  }`;

/**
 * Loads the commit a release tag points to and how it relates to the commit that was released.
 *
 * @param {{ repo: string, tag: string, baseSha: string, releaseRef: string }} options `baseSha` is the commit the
 * operator confirmed and `releaseRef` the branch it was released from
 */
export async function fetchReleaseTag({ repo, tag, baseSha, releaseRef }) {
  const [owner, name] = repo.split('/');
  const { stdout } = await $`gh api graphql -f query=${RELEASE_TAG_QUERY} -f owner=${owner} -f name=${name} \
    -f tagRef=${`refs/tags/${tag}`} -f branchRef=${`refs/heads/${tag}`}`.quiet();
  const { tag: tagRef, branch } = JSON.parse(stdout).data.repository;
  if (!tagRef) {
    throw new Error(`tag ${tag} was not found`);
  }
  // release-it pushes annotated tags, whose target is a tag object that in turn points to the commit
  const commitSha = tagRef.target.target?.oid ?? tagRef.target.oid;
  const [fromBase, toReleaseRef] = await Promise.all([
    $`gh api repos/${repo}/compare/${baseSha}...${commitSha}`.quiet(),
    $`gh api repos/${repo}/compare/${commitSha}...refs/heads/${releaseRef}`.quiet(),
  ]);
  const { status: statusFromBase, files: changedFiles } = JSON.parse(fromBase.stdout);
  return {
    commitSha,
    hasSameNamedBranch: !!branch,
    statusFromBase,
    changedFiles,
    releaseRefStatus: JSON.parse(toReleaseRef.stdout).status,
  };
}

/** Push runs of a workflow for a branch or tag name. The API filters by short name, so it returns both kinds. */
export async function listPushRuns({ repo, workflow, refName }) {
  const { stdout } = await $`gh api --method GET repos/${repo}/actions/workflows/${workflow}/runs \
    -f branch=${refName} -f event=push -f per_page=100`.quiet();
  return JSON.parse(stdout).workflow_runs;
}

function changesOnlyVersion({ status, patch }) {
  const changedLines = (patch ?? '').split('\n').filter((line) => /^[+-]/.test(line));
  return status === 'modified' && changedLines.length > 0 && changedLines.every((line) => /^[+-]\s*"version":\s*"[^"]*",?$/.test(line));
}

/**
 * Compares a tag (from `fetchReleaseTag`) with the version bump the release was expected to produce. One release can
 * stack a bump commit per application, so changes to any of `versionFiles` are accepted.
 *
 * @returns {string[]} the reasons the tag is not the expected version bump; empty when it matches
 */
export function getReleaseTagMismatches(releaseTag, { version, versionFile, versionFiles, releaseRef }) {
  const { hasSameNamedBranch, statusFromBase, changedFiles, releaseRefStatus } = releaseTag;
  const otherChanges = changedFiles.filter((file) => !versionFiles.includes(file.filename) || !changesOnlyVersion(file));
  const otherChangesSummary = [
    ...otherChanges.slice(0, 3).map(({ filename }) => filename),
    ...(otherChanges.length > 3 ? [`${otherChanges.length - 3} more`] : []),
  ].join(', ');
  const versionPatch = changedFiles.find(({ filename }) => filename === versionFile)?.patch ?? '';
  const setsVersion = versionPatch.split('\n').some((line) => line.startsWith('+') && line.includes(`"${version}"`));
  return [
    hasSameNamedBranch && 'a branch has the same name as the tag',
    statusFromBase !== 'ahead' && `tagged commit is ${statusFromBase} relative to the released commit`,
    !['ahead', 'identical'].includes(releaseRefStatus) && `tagged commit is not on ${releaseRef}`,
    otherChanges.length > 0 && `tagged commit changes more than versions (${otherChangesSummary})`,
    !setsVersion && `tagged commit does not set ${versionFile} to ${version}`,
  ].filter(Boolean);
}

/**
 * Compares a publish run (as returned by the REST API) with the release tag that should have triggered it.
 *
 * @returns {string[]} the reasons the run must not be approved; empty when it matches
 */
export function getPublishRunMismatches(run, { tag, commitSha, actorLogin }) {
  return [
    run.event !== 'push' && `event is ${run.event}`,
    run.actor?.login !== actorLogin && `triggered by ${run.actor?.login}`,
    run.head_branch !== tag && `ref is ${run.head_branch}`,
    run.head_sha !== commitSha && `commit is ${run.head_sha?.slice(0, 12)}, expected ${commitSha.slice(0, 12)}`,
  ].filter(Boolean);
}

/**
 * Picks the one run that belongs to the release. Nothing is picked when no run or several runs match.
 *
 * @param {string[]} tagMismatches from `getReleaseTagMismatches`; these rule out every run
 * @returns {{ run: object | null, rejected: { run: object, mismatches: string[] }[] }} `rejected` explains why no run
 * was picked, and is empty when one was
 */
export function selectPublishRun(runs, { tagMismatches, ...expected }) {
  const candidates = runs.map((run) => ({ run, mismatches: [...tagMismatches, ...getPublishRunMismatches(run, expected)] }));
  const matches = candidates.filter(({ mismatches }) => mismatches.length === 0);
  if (matches.length === 1) {
    return { run: matches[0].run, rejected: [] };
  }
  for (const { mismatches } of matches) {
    mismatches.push(`one of ${matches.length} runs that match this release`);
  }
  return { run: null, rejected: candidates };
}

/**
 * Finds the run of a publish workflow that a release tag triggered. The run is created when the tag is pushed, so it
 * normally exists already; poll briefly in case GitHub is slow to register it. Lookup failures are retried and then
 * returned rather than thrown, so the caller can report them and continue.
 *
 * @returns {Promise<{ run: object | null, rejected: { run: object, mismatches: string[] }[], tagMismatches: string[], error: Error | null }>}
 */
export async function findPublishRun({
  repo,
  workflow,
  tag,
  version,
  versionFile,
  versionFiles,
  baseSha,
  releaseRef,
  actorLogin,
  attempts = 10,
  delayMs = 3000,
}) {
  let result = { run: null, rejected: [], tagMismatches: [], error: null };
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    let runs = [];
    try {
      runs = await listPushRuns({ repo, workflow, refName: tag });
      const releaseTag = await fetchReleaseTag({ repo, tag, baseSha, releaseRef });
      const tagMismatches = getReleaseTagMismatches(releaseTag, { version, versionFile, versionFiles, releaseRef });
      const selection = selectPublishRun(runs, { tag, commitSha: releaseTag.commitSha, actorLogin, tagMismatches });
      result = { ...selection, tagMismatches, error: null };
      if (selection.run) {
        return result;
      }
    } catch (error) {
      result = { run: null, rejected: runs.map((run) => ({ run, mismatches: ['not checked'] })), tagMismatches: [], error };
    }
  }
  return result;
}
