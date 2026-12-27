/**
 * Detects whether the Salesforce managed package has unreleased changes.
 *
 * A package version only contains the package directories declared in
 * `apps-sfdx/sfdx-project.json`. The canvas web app is served by the Jetstream server, so changes
 * under `apps/` or `libs/` never need a new package version. Every package release is tagged
 * `salesforce-vX.Y.Z` on the commit that bumps the version, which makes that tag the baseline.
 *
 * Used by `scripts/release-preview.mjs` and `scripts/release-salesforce.mjs`.
 */
import { $, chalk } from 'zx';
import { getMergedPrsSince } from './gather-prs.mjs';
import { sanitizeLine } from './untrusted-text.mjs';

const SFDX_PROJECT_DIR = 'apps-sfdx';
const SFDX_PROJECT_FILE = `${SFDX_PROJECT_DIR}/sfdx-project.json`;
const FORCEIGNORE_FILE = `${SFDX_PROJECT_DIR}/.forceignore`;

export const SALESFORCE_TAG_PREFIX = 'salesforce-v';

/** Most recent `salesforce-v*` release tag, or null if the package has never been released. */
export async function getLatestSalesforceTag() {
  const raw = (await $`git tag --list ${`${SALESFORCE_TAG_PREFIX}[0-9]*`} --sort=-v:refname`.quiet()).stdout.trim();
  return raw ? raw.split('\n')[0] : null;
}

/**
 * Repo-relative paths whose changes alter the built package: each packaged directory, plus
 * sfdx-project.json (api version, replacements, ancestor) and .forceignore (which source files are
 * left out of the build). Unpackaged directories and the release scripts are deliberately left out.
 *
 * The packaged directories are read from the manifest as committed at each ref rather than from the
 * working tree, so the result does not depend on what is checked out. Passing both sides of a
 * comparison keeps a moved or removed package directory in the diff.
 */
export async function getSalesforcePackagePaths(refs = ['HEAD']) {
  const packagedDirectories = (await Promise.all(refs.map((ref) => getPackagedDirectoriesAtRef(ref)))).flat();
  return [...new Set([...packagedDirectories, SFDX_PROJECT_FILE, FORCEIGNORE_FILE])];
}

async function getPackagedDirectoriesAtRef(ref) {
  // Fails for an unknown ref so callers can report it; a ref that predates the manifest has no packaged directories
  await $`git rev-parse --verify --quiet ${`${ref}^{commit}`}`.quiet();
  const manifest = await $`git show ${`${ref}:${SFDX_PROJECT_FILE}`}`.quiet().nothrow();
  if (manifest.exitCode !== 0) {
    return [];
  }
  const { packageDirectories = [] } = JSON.parse(manifest.stdout);
  return packageDirectories
    .filter(({ package: packageName }) => Boolean(packageName))
    .map(({ path: directory }) => `${SFDX_PROJECT_DIR}/${directory}`);
}

/**
 * Compare the packaged source at `head` against the latest Salesforce release tag.
 *
 * `hasChanges` comes from the net diff, so a change that was later reverted does not count. The
 * PR and commit lists are context for what introduced the changes.
 *
 * @returns {Promise<null | { baseTag: string, hasChanges: boolean,
 *   changedFiles: Array<{ status: string, file: string }>,
 *   prs: Array<{ number: string, label: string }>, directCommits: Array<{ short: string, subject: string }> }>}
 *   null when no `salesforce-v*` tag exists.
 */
export async function getSalesforcePackageChanges({ head = 'HEAD' } = {}) {
  const baseTag = await getLatestSalesforceTag();
  if (!baseTag) {
    return null;
  }
  const packagePaths = await getSalesforcePackagePaths([baseTag, head]);

  const diffOutput = (await $`git diff --name-status ${`${baseTag}..${head}`} -- ${packagePaths}`.quiet()).stdout.trim();
  const changedFiles = diffOutput
    ? diffOutput.split('\n').map((line) => {
        const [status, ...files] = line.split('\t');
        return { status: status.charAt(0), file: sanitizeLine(files[files.length - 1]) };
      })
    : [];

  if (changedFiles.length === 0) {
    return { baseTag, hasChanges: false, changedFiles, prs: [], directCommits: [] };
  }

  const { prs, directCommits } = await getMergedPrsSince(baseTag, { path: packagePaths, head });
  return { baseTag, hasChanges: true, changedFiles, prs, directCommits };
}

/** Print the outcome of `getSalesforcePackageChanges` as a section of a release script's output. */
export function printSalesforcePackageChanges(packageChanges) {
  console.log(chalk.bold('  Salesforce managed package'));
  console.log(chalk.dim('  ─────────────────────────'));

  if (!packageChanges) {
    console.log(chalk.dim(`  No ${SALESFORCE_TAG_PREFIX}* tag found, so there is no release to compare against.`));
    console.log('');
    return;
  }

  const { baseTag, hasChanges, changedFiles, prs, directCommits } = packageChanges;
  if (!hasChanges) {
    console.log(`  ${chalk.green('✓')} No packaged changes since ${chalk.cyan(baseTag)}. No new package version needed.`);
    console.log('');
    return;
  }

  console.log(chalk.yellow(`  ⚠ ${changedFiles.length} packaged file(s) changed since ${baseTag}. A new package version is needed`));
  console.log(chalk.yellow(`    to ship them: ${chalk.bold('pnpm release:salesforce')}`));
  console.log('');
  for (const { number, label } of prs) {
    console.log(`  ${chalk.cyan(`#${number}`)}  ${label}`);
  }
  for (const { short, subject } of directCommits) {
    console.log(`  ${chalk.dim(short)}  ${subject}`);
  }
  if (prs.length > 0 || directCommits.length > 0) {
    console.log('');
  }
  for (const { status, file } of changedFiles) {
    console.log(`  ${chalk.dim(status)}  ${file}`);
  }
  console.log('');
}
