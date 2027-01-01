/**
 * Detects whether the Salesforce managed package has unreleased changes.
 *
 * A package version only contains the package directories declared in
 * `apps-sfdx/sfdx-project.json`. The canvas web app is served by the Jetstream server, so changes
 * under `apps/` or `libs/` never need a new package version. Every package release is tagged
 * on the commit that bumps the version (`salesforce-vX.Y.Z` for the canvas package,
 * `salesforce-eca-vX.Y.Z` for the ECA package), which makes the latest tag the baseline.
 *
 * Each releasable package is checked on its own. The key matches the `package` input of `sfdx-release.yml`.
 *
 * Used by `scripts/release-preview.mjs` and `scripts/release-salesforce.mjs`.
 */
import { $, chalk } from 'zx';
import { getMergedPrsSince } from './gather-prs.mjs';
import { sanitizeLine } from './untrusted-text.mjs';

const SFDX_PROJECT_DIR = 'apps-sfdx';
const SFDX_PROJECT_FILE = `${SFDX_PROJECT_DIR}/sfdx-project.json`;
const FORCEIGNORE_FILE = `${SFDX_PROJECT_DIR}/.forceignore`;

/**
 * Releasable packages. `packageName` is the `package` in sfdx-project.json. The Dev ECA package is internal
 * and never released, so it is not listed.
 */
export const SALESFORCE_PACKAGES = {
  canvas: { label: 'Jetstream for Salesforce', packageName: 'Jetstream for Salesforce', tagPrefix: 'salesforce-v' },
  eca: { label: 'Jetstream External Connected Apps', packageName: 'Jetstream External Connected Apps', tagPrefix: 'salesforce-eca-v' },
};

export const SALESFORCE_TAG_PREFIX = SALESFORCE_PACKAGES.canvas.tagPrefix;

function getSalesforcePackage(packageKey) {
  const salesforcePackage = SALESFORCE_PACKAGES[packageKey];
  if (!salesforcePackage) {
    throw new Error(`Unknown Salesforce package "${packageKey}". Expected one of: ${Object.keys(SALESFORCE_PACKAGES).join(', ')}.`);
  }
  return salesforcePackage;
}

/** Most recent release tag of the package (e.g. `salesforce-v*`), or null if it has never been released. */
export async function getLatestSalesforceTag(packageKey = 'canvas') {
  const { tagPrefix } = getSalesforcePackage(packageKey);
  const raw = (await $`git tag --list ${`${tagPrefix}[0-9]*`} --sort=-v:refname`.quiet()).stdout.trim();
  return raw ? raw.split('\n')[0] : null;
}

/**
 * Repo-relative paths whose changes alter the built package: the package's own directory, plus
 * .forceignore (which source files are left out of the build). Unpackaged directories and the release
 * scripts are deliberately left out. sfdx-project.json also alters the build, but it is shared by every
 * package, so it is compared separately (see `getPackageManifestAtRef`).
 *
 * The packaged directories are read from the manifest as committed at each ref rather than from the
 * working tree, so the result does not depend on what is checked out. Passing both sides of a
 * comparison keeps a moved or removed package directory in the diff.
 */
export async function getSalesforcePackagePaths(refs = ['HEAD'], packageKey = 'canvas') {
  const { packageName } = getSalesforcePackage(packageKey);
  const packagedDirectories = (await Promise.all(refs.map((ref) => getPackagedDirectoriesAtRef(ref, packageName)))).flat();
  return [...new Set([...packagedDirectories, FORCEIGNORE_FILE])];
}

async function getPackagedDirectoriesAtRef(ref, packageName) {
  const manifest = await readManifestAtRef(ref);
  return (manifest?.packageDirectories ?? [])
    .filter(({ package: directoryPackage }) => directoryPackage === packageName)
    .map(({ path: directory }) => `${SFDX_PROJECT_DIR}/${directory}`);
}

/** sfdx-project.json as committed at `ref`, or null when the ref predates the manifest */
async function readManifestAtRef(ref) {
  // Fails for an unknown ref so callers can report it
  await $`git rev-parse --verify --quiet ${`${ref}^{commit}`}`.quiet();
  const manifest = await $`git show ${`${ref}:${SFDX_PROJECT_FILE}`}`.quiet().nothrow();
  return manifest.exitCode === 0 ? JSON.parse(manifest.stdout) : null;
}

/**
 * The part of sfdx-project.json that alters this package's build: its own package directories and the
 * project-wide settings (api version, replacements, namespace). The other packages' directories and the
 * package aliases are left out, since releasing any package rewrites them and that would otherwise report
 * every other package as changed.
 */
async function getPackageManifestAtRef(ref, packageName) {
  const manifest = await readManifestAtRef(ref);
  if (!manifest) {
    return null;
  }
  const { packageDirectories = [], packageAliases: _packageAliases, ...projectSettings } = manifest;
  return JSON.stringify({
    projectSettings,
    packageDirectories: packageDirectories.filter(({ package: directoryPackage }) => directoryPackage === packageName),
  });
}

/**
 * Compare the packaged source at `head` against the latest release tag of the package.
 *
 * `hasChanges` comes from the net diff, so a change that was later reverted does not count. The
 * PR and commit lists are context for what introduced the changes.
 *
 * @returns {Promise<null | { baseTag: string, hasChanges: boolean,
 *   changedFiles: Array<{ status: string, file: string }>,
 *   prs: Array<{ number: string, label: string }>, directCommits: Array<{ short: string, subject: string }> }>}
 *   null when the package has no release tag yet.
 */
export async function getSalesforcePackageChanges({ head = 'HEAD', packageKey = 'canvas' } = {}) {
  const baseTag = await getLatestSalesforceTag(packageKey);
  if (!baseTag) {
    return null;
  }
  const { packageName } = getSalesforcePackage(packageKey);
  const packagePaths = await getSalesforcePackagePaths([baseTag, head], packageKey);
  const manifestChanged = (await getPackageManifestAtRef(baseTag, packageName)) !== (await getPackageManifestAtRef(head, packageName));

  const diffOutput = (await $`git diff --name-status ${`${baseTag}..${head}`} -- ${packagePaths}`.quiet()).stdout.trim();
  const changedFiles = diffOutput
    ? diffOutput.split('\n').map((line) => {
        const [status, ...files] = line.split('\t');
        return { status: status.charAt(0), file: sanitizeLine(files[files.length - 1]) };
      })
    : [];
  if (manifestChanged) {
    changedFiles.push({ status: 'M', file: SFDX_PROJECT_FILE });
  }

  if (changedFiles.length === 0) {
    return { baseTag, hasChanges: false, changedFiles, prs: [], directCommits: [] };
  }

  const contextPaths = manifestChanged ? [...packagePaths, SFDX_PROJECT_FILE] : packagePaths;
  const { prs, directCommits } = await getMergedPrsSince(baseTag, { path: contextPaths, head });
  return { baseTag, hasChanges: true, changedFiles, prs, directCommits };
}

/** Print the outcome of `getSalesforcePackageChanges` as a section of a release script's output. */
export function printSalesforcePackageChanges(packageChanges, packageKey = 'canvas') {
  const { tagPrefix } = getSalesforcePackage(packageKey);
  console.log(chalk.bold(packageKey === 'canvas' ? '  Salesforce managed package' : `  Salesforce managed package (${packageKey})`));
  console.log(chalk.dim('  ─────────────────────────'));

  if (!packageChanges) {
    console.log(chalk.dim(`  No ${tagPrefix}* tag found, so there is no release to compare against.`));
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
