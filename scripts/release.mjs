#!/usr/bin/env node

/**
 * Interactive release script.
 * Triggers the GitHub Actions release workflow and auto-approves the deployment review.
 * For desktop releases it also approves the `desktop-release` review on the macOS and Windows
 * publish runs that the pushed `desktop-v*` tag triggers, once the release run succeeds.
 * For web extension releases it watches the store publish run that the pushed `web-ext-v*` tag
 * triggers, approving its `web-extension-release` reviews, then downloads the built zips.
 *
 * Usage: node scripts/release.mjs
 */

import { checkbox, confirm, select } from '@inquirer/prompts';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { $, chalk } from 'zx';
import { bumpVersion, RELEASE_TARGETS, resolveBaseVersion, ROOT } from './lib/release-versions.mjs';
import { dispatchWorkflow, findPublishRun, getRunMismatches } from './lib/workflow-dispatch.mjs';

const REPO = 'jetstreamapp/jetstream';
const WORKFLOW = 'release.yml';
// Bot account of the GitHub App that release.yml uses to push version bumps and tags
const RELEASE_APP_LOGIN = 'jetstream-bot[bot]';
const RELEASE_ENVIRONMENT = 'production';
const DESKTOP_ENVIRONMENT = 'desktop-release';
const DESKTOP_PUBLISH_WORKFLOWS = [
  { file: 'publish-desktop-macos.yml', label: 'macOS' },
  { file: 'publish-desktop-windows.yml', label: 'Windows' },
];
const WEB_EXTENSION_ENVIRONMENT = 'web-extension-release';
const WEB_EXTENSION_PUBLISH_WORKFLOW = 'publish-web-extension.yml';
const WEB_EXTENSION_DOWNLOAD_DIR = 'dist/web-extension-release';
const RELEASE_NOTES_DIR = path.join(ROOT, 'apps/docs/release-notes');

const STATUS_COLORS = {
  completed: chalk.green,
  success: chalk.green,
  failure: chalk.red,
  cancelled: chalk.red,
  skipped: chalk.gray,
  in_progress: chalk.yellow,
  queued: chalk.cyan,
  waiting: chalk.cyan,
};

function colorStatus(value) {
  const fn = STATUS_COLORS[/** @type {keyof typeof STATUS_COLORS} */ (value)] ?? chalk.white;
  return fn(value);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runUrlFor(runId) {
  return `https://github.com/${REPO}/actions/runs/${runId}`;
}

// Polls until the run is waiting on a review for `environmentName` and returns that environment's id, or null if
// the review never appears. Matching by name means only the expected environment is ever approved.
async function waitForPendingEnvironmentId(runId, environmentName, { attempts = 20, onAttempt } = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    await sleep(3000);
    onAttempt?.();
    const pending = JSON.parse((await $`gh api repos/${REPO}/actions/runs/${runId}/pending_deployments`.quiet()).stdout);
    const match = pending.find(({ environment }) => environment.name === environmentName);
    if (match) {
      return match.environment.id;
    }
  }
  return null;
}

async function approveDeployment(runId, environmentId) {
  await $`gh api repos/${REPO}/actions/runs/${runId}/pending_deployments \
    --method POST \
    -f state=approved \
    -f comment="Approved via release script" \
    -F environment_ids[]=${environmentId}`.quiet();
}

// Approves every `environmentName` review the run asks for until `signal` is aborted. For runs where the review only
// appears after a long build, or where several jobs use the environment and may not start waiting at the same moment.
async function approveReviewsUntilAborted(runId, environmentName, signal) {
  while (!signal.aborted) {
    try {
      const environmentId = await waitForPendingEnvironmentId(runId, environmentName, { attempts: 1 });
      if (environmentId && !signal.aborted) {
        await approveDeployment(runId, environmentId);
      }
    } catch (error) {
      // Keep polling, a transient API failure must not leave the run waiting
      if (!signal.aborted) {
        console.log(chalk.yellow(`\nCould not approve ${environmentName}, retrying: ${error.stderr?.trim() || error.message}`));
      }
    }
  }
}

// Looks for a release-note file (e.g. `2026-06-22-v10.4.0.mdx`) for the given web version.
async function hasReleaseNoteFor(version) {
  try {
    const files = await readdir(RELEASE_NOTES_DIR);
    return files.some((file) => file.endsWith(`-v${version}.mdx`));
  } catch {
    return false;
  }
}

// ── Detect branch ──────────────────────────────────────────────────────────
// Hotfix branches release themselves (patch only). Everything else releases main.
const currentBranch = (await $`git rev-parse --abbrev-ref HEAD`.quiet()).stdout.trim();
const isHotfix = currentBranch.startsWith('hotfix/');
const releaseRef = isHotfix ? currentBranch : 'main';

// ── Header ─────────────────────────────────────────────────────────────────
console.log('\n' + chalk.bold.cyan('  Jetstream Release') + '\n');

// Hotfix releases ship straight from the branch (not main), so make the mode
// impossible to miss before the user starts toggling platforms.
if (isHotfix) {
  const lines = ['  🚨  HOTFIX RELEASE — patch only  ', `  releasing from ${currentBranch}  `];
  const width = Math.max(...lines.map((line) => line.length));
  const banner = chalk.bgRed.white.bold;
  const padded = (text) => banner(text + ' '.repeat(width - text.length));
  console.log('  ' + banner(' '.repeat(width)));
  for (const line of lines) {
    console.log('  ' + padded(line));
  }
  console.log('  ' + banner(' '.repeat(width)));
  console.log('');
}

// ── Fetch tags ─────────────────────────────────────────────────────────────
// Ensure compare links reference the actual latest release, not a stale local tag.
process.stdout.write(chalk.dim('  Fetching tags... '));
try {
  await $`git fetch origin --tags --prune --quiet`.quiet();
  console.log(chalk.green('done'));
} catch {
  console.log(chalk.yellow('skipped (offline?)'));
}

// ── Compare links ──────────────────────────────────────────────────────────
async function latestTag(pattern) {
  const result = await $`git tag --list ${pattern} --sort=-v:refname`.quiet();
  return (
    result.stdout
      .split('\n')
      .find((line) => line.trim().length > 0)
      ?.trim() ?? null
  );
}

const [webTag, extensionTag, desktopTag] = await Promise.all([latestTag('v[0-9]*'), latestTag('web-ext-v*'), latestTag('desktop-v*')]);

function compareUrl(tag) {
  return tag ? `https://github.com/${REPO}/compare/${tag}...${releaseRef}` : chalk.dim('(no prior tag found)');
}

console.log(chalk.dim('  Compare with latest release:'));
console.log(`  ${chalk.dim('web')}       ${chalk.underline.blue(compareUrl(webTag))}`);
console.log(`  ${chalk.dim('extension')} ${chalk.underline.blue(compareUrl(extensionTag))}`);
console.log(`  ${chalk.dim('desktop')}   ${chalk.underline.blue(compareUrl(desktopTag))}`);
console.log('');

// ── Prompt: bump type ──────────────────────────────────────────────────────
const bump = isHotfix
  ? 'patch'
  : await select({
      message: 'Version bump type',
      choices: [
        { value: 'patch', name: 'patch  – bug fixes' },
        { value: 'minor', name: 'minor  – new features' },
        { value: 'major', name: 'major  – breaking changes' },
      ],
      default: 'patch',
    });

// ── Prompt: platforms ─────────────────────────────────────────────────────
const platforms = await checkbox({
  message: 'Select platforms to release (space to toggle, enter to confirm)',
  choices: [
    { value: 'web', name: 'Web application' },
    { value: 'extension', name: 'Web extension' },
    { value: 'desktop', name: 'Desktop application' },
  ],
  validate(selected) {
    return selected.length > 0 ? true : 'Select at least one platform';
  },
});

const releaseWeb = platforms.includes('web');
const releaseExtension = platforms.includes('extension');
const releaseDesktop = platforms.includes('desktop');

// ── Resolve planned versions ───────────────────────────────────────────────
// Each version is bumped from the higher of the file on this branch and the app's
// latest tag. They only differ on hotfix branches, where the workflow re-syncs the
// files first (see scripts/sync-hotfix-versions.mjs) — mirror that here so the
// preview shows the versions that will actually be released.
const plannedVersions = new Map();
for (const target of RELEASE_TARGETS.filter(({ key }) => platforms.includes(key))) {
  const planned = await resolveBaseVersion(target);
  plannedVersions.set(target.key, { ...planned, nextVersion: bumpVersion(planned.baseVersion, bump) });
}

function platformSummary(platform) {
  const planned = plannedVersions.get(platform);
  if (!planned) {
    return chalk.dim('no');
  }
  const staleNote = planned.isStale
    ? chalk.yellow(`  (branch file says ${planned.fileVersion}; ${planned.taggedVersion} already released)`)
    : '';
  return `${chalk.green('yes')}  ${chalk.dim(`${planned.baseVersion} →`)} ${chalk.cyan(planned.nextVersion)}${staleNote}`;
}

// The workflow runs the remote tip of the ref, so that is the commit the operator is approving. It is
// captured now and the dispatched run must match it before the deployment is approved.
let expectedHeadSha;
try {
  expectedHeadSha = (await $`git rev-parse --verify ${`origin/${releaseRef}^{commit}`}`.quiet()).stdout.trim();
} catch {
  console.error(chalk.red(`\norigin/${releaseRef} was not found. Push the branch first.`));
  process.exit(1);
}

// ── Confirm ────────────────────────────────────────────────────────────────
console.log('');
console.log(chalk.bold('  Release summary'));
console.log(chalk.dim('  ─────────────────────────'));
console.log(`  ${chalk.dim('branch')}    ${chalk.cyan(releaseRef)}${isHotfix ? '  ' + chalk.bgRed.white.bold(' HOTFIX ') : ''}`);
console.log(`  ${chalk.dim('commit')}    ${chalk.cyan(expectedHeadSha.slice(0, 12))}`);
console.log(`  ${chalk.dim('bump')}      ${chalk.cyan(bump)}`);
console.log(`  ${chalk.dim('web')}       ${platformSummary('web')}`);
console.log(`  ${chalk.dim('extension')} ${platformSummary('extension')}`);
console.log(`  ${chalk.dim('desktop')}   ${platformSummary('desktop')}`);
console.log('');

// ── Release-note reminder ──────────────────────────────────────────────────
// Release notes live in apps/docs/release-notes and land via a normal PR — either
// before the release is cut, or backfilled afterward (the /release-notes command
// targets the new tag automatically once it exists). If one is missing for the
// upcoming web version, remind the user but let them proceed and backfill.
// See CONTRIBUTING.md → Releasing → Release notes.
if (releaseWeb) {
  const { nextVersion: nextWebVersion } = plannedVersions.get('web');
  if (!(await hasReleaseNoteFor(nextWebVersion))) {
    console.log(chalk.yellow(`  ⚠ No release note found for v${nextWebVersion}.`));
    console.log(chalk.dim(`    Draft one with the Claude Code /release-notes command (or pnpm release-notes:context) —`));
    console.log(chalk.dim(`    either now, or after the release is cut (/release-notes targets the new tag automatically).`));
    const proceedWithoutNote = await confirm({ message: 'Continue the release without a release note?', default: false });
    if (!proceedWithoutNote) {
      console.log(chalk.yellow('\nAborted — draft the release note first.'));
      process.exit(0);
    }
    console.log('');
  }
}

const confirmMessage = isHotfix
  ? `Trigger ${chalk.bgRed.white.bold(' HOTFIX ')} release from ${chalk.cyan(currentBranch)}?`
  : 'Trigger release workflow?';
const ok = await confirm({ message: confirmMessage, default: !isHotfix });
if (!ok) {
  console.log(chalk.yellow('\nAborted.'));
  process.exit(0);
}

// ── Trigger workflow ───────────────────────────────────────────────────────
const currentUserLogin = (await $`gh api user --jq .login`.quiet()).stdout.trim();

console.log('\n' + chalk.bold('Triggering workflow...'));

const runId = await dispatchWorkflow({
  repo: REPO,
  workflow: WORKFLOW,
  ref: releaseRef,
  inputs: {
    bump,
    release_web: String(releaseWeb),
    release_web_extension: String(releaseExtension),
    release_desktop: String(releaseDesktop),
  },
});

if (!runId) {
  console.error(chalk.red('The workflow was dispatched but GitHub did not return its run ID. Approve manually via the GitHub UI:'));
  console.log('  ' + chalk.underline.blue(`https://github.com/${REPO}/actions/workflows/${WORKFLOW}`));
  process.exit(1);
}

console.log(chalk.dim('Run ID ') + chalk.green(runId));

// Only approve the run this invocation dispatched, for the commit shown in the summary
const dispatchedRun = JSON.parse((await $`gh api repos/${REPO}/actions/runs/${runId}`.quiet()).stdout);
const runMismatches = getRunMismatches(dispatchedRun, { actorLogin: currentUserLogin, headSha: expectedHeadSha });
if (runMismatches.length > 0) {
  console.error(chalk.red(`\nRun ${runId} does not match this release (${runMismatches.join('; ')}). Not approving it.`));
  console.log('  ' + chalk.underline.blue(runUrlFor(runId)));
  process.exit(1);
}

// ── Wait for the deployment review to appear ───────────────────────────────
process.stdout.write(chalk.dim('Waiting for deployment review'));

const environmentId = await waitForPendingEnvironmentId(runId, RELEASE_ENVIRONMENT, {
  onAttempt: () => process.stdout.write(chalk.dim('.')),
});

console.log('');

if (!environmentId) {
  console.error(chalk.red(`\nNo pending ${RELEASE_ENVIRONMENT} review found. Approve manually:`));
  console.log('  ' + chalk.underline.blue(runUrlFor(runId)));
  process.exit(1);
}

// ── Approve ────────────────────────────────────────────────────────────────
process.stdout.write(chalk.dim(`Approving deployment... `));
await approveDeployment(runId, environmentId);
console.log(chalk.green('approved'));

// ── Print recovery commands early ──────────────────────────────────────────
// Print these before the status check / watch so they remain available in
// scrollback even if the user cancels (Ctrl+C) the watch step below.
const runUrl = runUrlFor(runId);
const desktopReleaseTag = releaseDesktop ? `desktop-v${plannedVersions.get('desktop').nextVersion}` : null;
const extensionReleaseTag = releaseExtension ? `web-ext-v${plannedVersions.get('extension').nextVersion}` : null;
console.log('');
console.log(chalk.dim('  To check again:'));
console.log('  ' + chalk.cyan(`gh run view ${runId} --repo ${REPO}`));
if (extensionReleaseTag) {
  console.log('');
  console.log(chalk.dim(`  The ${extensionReleaseTag} tag triggers the store publish. If it fails, re-run the failed store job, or:`));
  console.log('  ' + chalk.cyan(`gh workflow run ${WEB_EXTENSION_PUBLISH_WORKFLOW} --repo ${REPO} -f tag=${extensionReleaseTag}`));
}
if (desktopReleaseTag) {
  console.log('');
  console.log(chalk.dim(`  Desktop publish runs wait for ${DESKTOP_ENVIRONMENT} approval, given below once the release succeeds.`));
  console.log(chalk.dim('  If you stop watching first, approve them from:'));
  console.log('  ' + chalk.underline.blue(`https://github.com/${REPO}/actions?query=branch%3A${desktopReleaseTag}`));
}
console.log('');
console.log(`  ${chalk.dim('url')}  ${chalk.underline.blue(runUrl)}`);
console.log('');

// ── Initial status check ───────────────────────────────────────────────────
process.stdout.write(chalk.dim('Checking run status... '));
await new Promise((resolve) => setTimeout(resolve, 3000));

const statusResult = await $`gh run view ${runId} --repo ${REPO} --json status,conclusion,jobs \
    --jq '{status: .status, conclusion: .conclusion, jobs: [.jobs[] | {name: .name, status: .status, conclusion: .conclusion, databaseId: .databaseId}]}'`.quiet();

const { status, conclusion, jobs } = JSON.parse(statusResult.stdout);
console.log(colorStatus(conclusion ?? status));

console.log('');
console.log(chalk.bold('  Run status'));
console.log(chalk.dim('  ─────────────────────────'));
console.log(`  ${chalk.dim('status')}  ${colorStatus(status)}${conclusion ? chalk.dim(' → ') + colorStatus(conclusion) : ''}`);

let firstJobId = null;
if (jobs.length > 0) {
  console.log(`  ${chalk.dim('jobs')}`);
  for (const { name, status: jobStatus, conclusion: jobConclusion, databaseId } of jobs) {
    const jobState = jobConclusion ?? jobStatus;
    const jobId = databaseId ?? null;
    if (!firstJobId && jobId) {
      firstJobId = jobId;
    }
    console.log(`    ${chalk.dim('•')} ${name}  ${colorStatus(jobState)}`);
  }
}

// ── Fetch job logs ─────────────────────────────────────────────────────────
if (firstJobId) {
  console.log('');
  process.stdout.write(chalk.dim('Fetching job logs... '));
  try {
    const jobLogsResult = await $`gh run view --job=${firstJobId} --repo ${REPO}`.quiet();
    console.log(chalk.green('done'));
    console.log('');
    console.log(chalk.bold('  Job logs'));
    console.log(chalk.dim('  ─────────────────────────'));
    console.log(jobLogsResult.stdout);
  } catch {
    console.log(chalk.yellow('unavailable'));
  }
}

if (firstJobId) {
  console.log('');
  console.log(chalk.dim('  Job command:'));
  console.log('  ' + chalk.cyan(`gh run view --job=${firstJobId} --repo ${REPO}`));
  console.log('');
}

// ── Watch the run ─────────────────────────────────────────────────────────
console.log(chalk.bold('Watching workflow run...\n'));
try {
  await $({ stdio: 'inherit' })`gh run watch ${runId} --repo ${REPO} --exit-status`;
} catch {
  // User cancelled (ctrl+c) or the run failed
  console.log(chalk.red('\nWorkflow run did not complete successfully.'));
  process.exit(1);
}

// ── Find publish runs ─────────────────────────────────────────────────────
// Returns the id of the publish run this release's tag triggered. When no run can be matched to this release, prints why
// along with the urls to review, and returns null.
async function findPublishRunId(workflowFile, platform) {
  const { tagPrefix, versionFile } = RELEASE_TARGETS.find(({ key }) => key === platform);
  const { nextVersion } = plannedVersions.get(platform);
  const tag = `${tagPrefix}${nextVersion}`;
  const { run, rejected, tagMismatches, error } = await findPublishRun({
    repo: REPO,
    workflow: workflowFile,
    tag,
    version: nextVersion,
    versionFile,
    versionFiles: RELEASE_TARGETS.map((target) => target.versionFile),
    baseSha: expectedHeadSha,
    releaseRef,
    actorLogin: RELEASE_APP_LOGIN,
  });
  if (run) {
    return run.id;
  }

  if (error) {
    console.log(chalk.red(`  could not look up the run for ${tag} — ${error.stderr?.trim() || error.message}`));
  } else if (rejected.length > 0) {
    console.log(chalk.yellow(`  no run could be matched to ${tag}, not approving`));
  } else {
    console.log(chalk.yellow(`  ${[`no run found for ${tag}`, ...tagMismatches].join('; ')}`));
  }
  for (const { run: rejectedRun, mismatches } of rejected) {
    console.log(`    ${chalk.underline.blue(runUrlFor(rejectedRun.id))}  ${chalk.yellow(mismatches.join('; '))}`);
  }
  console.log(chalk.dim('    Review manually: ') + chalk.underline.blue(`https://github.com/${REPO}/actions/workflows/${workflowFile}`));
  return null;
}

// ── Approve desktop publish runs ──────────────────────────────────────────
// The `desktop-v*` tag pushed by release.yml triggers the macOS and Windows publish workflows, which wait on the
// `desktop-release` environment. Approving only after the release run succeeded keeps a failed release from
// shipping a desktop build.
if (desktopReleaseTag) {
  console.log('');
  console.log(chalk.bold(`Approving desktop publish runs for ${desktopReleaseTag}...`));
  for (const { file, label } of DESKTOP_PUBLISH_WORKFLOWS) {
    process.stdout.write(chalk.dim(`  ${label.padEnd(8)} `));
    try {
      const desktopRunId = await findPublishRunId(file, 'desktop');
      if (!desktopRunId) {
        continue;
      }
      const desktopEnvironmentId = await waitForPendingEnvironmentId(desktopRunId, DESKTOP_ENVIRONMENT, { attempts: 10 });
      if (!desktopEnvironmentId) {
        console.log(
          chalk.yellow(`no pending ${DESKTOP_ENVIRONMENT} review — approve manually if needed: `) +
            chalk.underline.blue(runUrlFor(desktopRunId)),
        );
        continue;
      }
      await approveDeployment(desktopRunId, desktopEnvironmentId);
      console.log(chalk.green('approved  ') + chalk.underline.blue(runUrlFor(desktopRunId)));
    } catch (error) {
      console.log(chalk.red(`failed — ${error.stderr?.trim() || error.message}`));
    }
  }
}

// ── Watch web extension publish ───────────────────────────────────────────
// The `web-ext-v*` tag pushed by release.yml triggers the store publish. A failure there leaves the release intact:
// re-run the failed store job, or dispatch the workflow again for the same tag.
if (extensionReleaseTag) {
  console.log('');
  console.log(chalk.bold(`Watching web extension publish for ${extensionReleaseTag}...`));
  const publishRunId = await findPublishRunId(WEB_EXTENSION_PUBLISH_WORKFLOW, 'extension');
  if (publishRunId) {
    console.log(`  ${chalk.dim('url')}  ${chalk.underline.blue(runUrlFor(publishRunId))}`);
    console.log(chalk.dim(`  The ${WEB_EXTENSION_ENVIRONMENT} review is approved automatically once the build finishes. If you stop`));
    console.log(chalk.dim('  watching before then, approve it at that url.\n'));
    const approvalController = new AbortController();
    const approvals = approveReviewsUntilAborted(publishRunId, WEB_EXTENSION_ENVIRONMENT, approvalController.signal);
    try {
      await $({ stdio: 'inherit' })`gh run watch ${publishRunId} --repo ${REPO} --exit-status`;
    } catch {
      console.log(chalk.red('\nWeb extension publish did not complete successfully. The release itself is done; to retry:'));
      console.log('  ' + chalk.cyan(`gh run rerun ${publishRunId} --failed --repo ${REPO}`));
    } finally {
      approvalController.abort();
      await approvals;
    }

    // The build job uploads the zips before either store job runs, so they are downloadable even if a store failed
    const downloadCommand = `rm -rf ${WEB_EXTENSION_DOWNLOAD_DIR} && gh run download ${publishRunId} --name web-extension-build --dir ${WEB_EXTENSION_DOWNLOAD_DIR} --repo ${REPO}`;
    try {
      await $`rm -rf ${WEB_EXTENSION_DOWNLOAD_DIR} && gh run download ${publishRunId} --name web-extension-build --dir ${WEB_EXTENSION_DOWNLOAD_DIR} --repo ${REPO}`;
      console.log(chalk.green(`Downloaded web extension zips to ${WEB_EXTENSION_DOWNLOAD_DIR}/web-extension-build`));
    } catch {
      console.log(chalk.red('Failed to download web extension zips.'));
      console.log('  ' + chalk.cyan(downloadCommand));
    }
  }
}

// ── Sync local main ───────────────────────────────────────────────────────
// release-it commits the version bumps and tags on whichever branch the workflow
// ran from, so a normal release leaves local main behind — pull it down now. This
// runs regardless of the branch checked out at this point: the release takes a
// while and the user may have switched branches (e.g. to draft release notes).
//
// Hotfix releases commit to the hotfix branch instead; main only catches up once
// that branch is merged back via PR. The fetch below still brings down the new
// tags, so main stays the only branch worth pulling here.

// Returns the worktree path where the branch is checked out, or null if it isn't
// checked out anywhere. Git refuses to update a branch ref that any worktree has
// checked out, so `git fetch origin main:main` is only safe when this is null.
async function worktreePathForBranch(branch) {
  const result = await $`git worktree list --porcelain`.quiet();
  let worktreePath = null;
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      worktreePath = line.slice('worktree '.length).trim();
    } else if (line.trim() === `branch refs/heads/${branch}`) {
      return worktreePath;
    }
  }
  return null;
}

// git writes progress ("From github.com:...") to stderr even when the command
// fails, so the first line never explains anything — pull out the line that does.
function gitFailureReason(error) {
  const lines = String(error.stderr || error.message || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.find((line) => /^(fatal|error):/i.test(line)) ?? lines.at(-1) ?? 'unknown error';
}

console.log('');
process.stdout.write(chalk.dim('Updating local main... '));

// Resolved before the network calls so the hint printed on failure is always the
// command this would have run — `git fetch origin main:main` is rejected outright
// when a worktree has main checked out.
let recoveryCommand = 'git fetch origin main:main';
try {
  const mainWorktree = await worktreePathForBranch('main');
  if (mainWorktree) {
    recoveryCommand = `git -C ${mainWorktree} merge --ff-only origin/main`;
  }

  await $`git fetch origin --tags --prune --quiet`.quiet();

  if (mainWorktree) {
    // The fetch above already updated origin/main, so fast-forward in place
    // wherever main lives (this worktree or another one) — no second round trip.
    await $({ cwd: mainWorktree })`git merge --ff-only origin/main`.quiet();
    const currentWorktree = (await $`git rev-parse --show-toplevel`.quiet()).stdout.trim();
    console.log(chalk.green('done') + (mainWorktree === currentWorktree ? '' : chalk.dim(` (${mainWorktree})`)));
  } else {
    // main isn't checked out anywhere, so fast-forward the ref directly
    await $`git fetch origin main:main`.quiet();
    console.log(chalk.green('done'));
  }
} catch (error) {
  console.log(chalk.yellow('skipped'));
  console.log(chalk.dim(`  ${gitFailureReason(error)}`));
  console.log('  ' + chalk.cyan(recoveryCommand));
}
