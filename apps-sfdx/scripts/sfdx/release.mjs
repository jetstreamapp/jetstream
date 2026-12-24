#!/usr/bin/env node

/**
 * In-workflow Salesforce managed package release worker.
 *
 * Runs inside the `sfdx-release.yml` GitHub Action after Dev Hub auth, as two commands so the
 * workflow can generate a short-lived GitHub token between them:
 *
 *   release.mjs create
 *     1. Bumps `versionName` / `versionNumber` in sfdx-project.json
 *     2. Creates a new package version (`sf package version create`) and outputs its id
 *   release.mjs publish  (needs the git identity and remote configured)
 *     3. Optionally promotes the version to "released"
 *     4. Regenerates the released version list shown on the docs site
 *     5. Commits the bump, tags `<tag prefix>X.Y.Z`, and cuts a GitHub release
 *     6. Writes a rich job summary including the install URL
 *
 * Two packages can be released (see RELEASE_PACKAGES): `canvas` (the default) and `eca`. The
 * "Jetstream External Connected Apps - Dev" package is internal and is deliberately not a release target.
 *
 * Uses only Node built-ins so CI does not need to install apps-sfdx dependencies.
 *
 * Required env: BUMP (patch|minor|major).
 *   create: SFDX_INSTALLATION_PASSWORD for packages that use an installation key.
 *   publish: PACKAGE_VERSION_ID, PROMOTE (true|false).
 * Optional env: PACKAGE (canvas|eca, default canvas), REPO, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY,
 * DRY_RUN (true skips all sf/git/gh side effects).
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOCS_PACKAGES, writeDocsPackageVersions } from './docs-package-versions.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
// apps-sfdx root – sf commands must run here so they can locate sfdx-project.json
const sfdxProjectDir = path.resolve(scriptDir, '../..');
const sfdxProjectFile = path.join(sfdxProjectDir, 'sfdx-project.json');

/**
 * Everything that differs between the releasable packages. Keys are the values accepted by PACKAGE.
 * - installationKey: 'required' passes SFDX_INSTALLATION_PASSWORD to `sf package version create`,
 *   'bypass' creates a version anyone can install without a key.
 * - codeCoverage: only packages with Apex have coverage to compute (and `--code-coverage` is what allows promoting them).
 */
const RELEASE_PACKAGES = {
  canvas: {
    packageName: DOCS_PACKAGES.canvas.packageName,
    tagPrefix: 'salesforce-v',
    commitLabel: 'salesforce',
    releaseTitle: 'Jetstream for Salesforce',
    summaryTitle: 'Salesforce Managed Package Release',
    docsVersionsFile: DOCS_PACKAGES.canvas.versionsFile,
    codeCoverage: true,
    installationKey: 'required'
  },
  eca: {
    packageName: DOCS_PACKAGES.eca.packageName,
    tagPrefix: 'salesforce-eca-v',
    commitLabel: 'salesforce eca',
    releaseTitle: 'Jetstream External Connected Apps',
    summaryTitle: 'Salesforce External Connected Apps Package Release',
    docsVersionsFile: DOCS_PACKAGES.eca.versionsFile,
    codeCoverage: false,
    // PENDING PRODUCT DECISION: whether this package needs an installation key. To require one, change this
    // to 'required' (the workflow already passes SFDX_INSTALLATION_PASSWORD to every release).
    installationKey: 'bypass'
  }
};
const PUSH_ATTEMPTS = 3;

const packageKey = process.env.PACKAGE || 'canvas';
const releasePackage = RELEASE_PACKAGES[packageKey];
if (!releasePackage) {
  fail(`Invalid PACKAGE "${packageKey}". Expected one of: ${Object.keys(RELEASE_PACKAGES).join(', ')}.`);
}
const { packageName, tagPrefix, commitLabel, releaseTitle, summaryTitle, docsVersionsFile, codeCoverage } = releasePackage;
const requiresInstallationKey = releasePackage.installationKey === 'required';

const command = process.argv[2];
const bump = requireEnv('BUMP');
const promote = process.env.PROMOTE === 'true';
const isDryRun = process.env.DRY_RUN === 'true';
const repo = process.env.REPO ?? 'jetstreamapp/jetstream';

if (!['patch', 'minor', 'major'].includes(bump)) {
  fail(`Invalid BUMP "${bump}". Expected one of: patch, minor, major.`);
}

const projectJson = JSON.parse(readFileSync(sfdxProjectFile, 'utf8'));
const defaultPackage = projectJson.packageDirectories?.find(({ package: pkg }) => pkg === packageName);
if (!defaultPackage) {
  fail(`Could not find package "${packageName}" in sfdx-project.json.`);
}

if (command === 'create') {
  createPackageVersion();
} else if (command === 'publish') {
  publishPackageVersion();
} else {
  fail(`Unknown command "${command ?? ''}". Expected one of: create, publish.`);
}

function createPackageVersion() {
  const installationKey = requiresInstallationKey ? (isDryRun ? 'dry-run-key' : requireEnv('SFDX_INSTALLATION_PASSWORD')) : null;

  // ── 1. Bump version in sfdx-project.json ──────────────────────────────────
  const version = nextVersion(defaultPackage.versionNumber, bump);
  const versionString = `${version.major}.${version.minor}.${version.patch}`;
  console.log(`Releasing ${packageName} ${versionString} (${bump} bump from ${defaultPackage.versionNumber})`);

  defaultPackage.versionName = `v${versionString}`;
  defaultPackage.versionNumber = `${versionString}.NEXT`;
  writeFileSync(sfdxProjectFile, `${JSON.stringify(projectJson, null, 2)}\n`);

  // ── 2. Create the package version ─────────────────────────────────────────
  // `--json` keeps output parseable; `--code-coverage` is required to later promote a package that has Apex.
  console.log('\nCreating package version (this can take several minutes)...');
  const createResult = isDryRun
    ? { result: { SubscriberPackageVersionId: '04tXXXXXXXXXXXXXXX' } }
    : JSON.parse(
        captureSf([
          'package',
          'version',
          'create',
          '--package',
          packageName,
          ...(requiresInstallationKey ? ['--installation-key', installationKey] : ['--installation-key-bypass']),
          ...(codeCoverage ? ['--code-coverage'] : []),
          '--wait',
          '90',
          '--json'
        ])
      );

  const subscriberPackageVersionId = createResult?.result?.SubscriberPackageVersionId;
  if (!subscriberPackageVersionId) {
    fail(`Package version create did not return a SubscriberPackageVersionId.\n${JSON.stringify(createResult, null, 2)}`);
  }
  console.log(`Created package version: ${subscriberPackageVersionId}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `package-version-id=${subscriberPackageVersionId}\n`);
  }
}

function publishPackageVersion() {
  const subscriberPackageVersionId = requireEnv('PACKAGE_VERSION_ID');
  // `create` already bumped the file
  const versionString = defaultPackage.versionNumber.replace(/\.NEXT$/, '');
  const tag = `${tagPrefix}${versionString}`;
  console.log(`Promote to released: ${promote ? 'yes' : 'no (beta)'}`);

  // ── 3. Promote (optional) ─────────────────────────────────────────────────
  if (promote && !isDryRun) {
    console.log('\nPromoting package version to released...');
    captureSf(['package', 'version', 'promote', '--package', subscriberPackageVersionId, '--no-prompt', '--json']);
    console.log('Promoted.');
  }

  // ── 4. Regenerate the docs version list ─────────────────────────────────────
  // The package version already exists at this point, so a failure here must not stop the bump from
  // being committed and tagged. The list is rebuilt from the Dev Hub, so the next release (or running
  // docs-package-versions.mjs by hand) repairs it.
  let docsVersionsError = null;
  if (!isDryRun) {
    console.log('\nRegenerating the docs package version list...');
    try {
      writeDocsPackageVersions(packageKey);
    } catch (error) {
      docsVersionsError = error.message;
      console.error(`Warning: could not regenerate the docs package version list: ${docsVersionsError}`);
    }
  }

  // ── 5. Commit, tag, push, GitHub release ────────────────────────────────────
  if (!isDryRun) {
    console.log('\nCommitting version bump and creating tag...');
    git(['add', 'sfdx-project.json', docsVersionsFile]);
    git(['commit', '-m', `chore: release ${commitLabel} ${tag.replace(tagPrefix, 'v')}`]);
    git(['tag', tag]);
    pushReleaseCommit(tag);

    console.log('Creating GitHub release...');
    exec(
      'gh',
      [
        'release',
        'create',
        tag,
        '--title',
        `${releaseTitle} ${versionString}`,
        '--notes',
        releaseNotes({ versionString, subscriberPackageVersionId })
      ],
      {
        cwd: sfdxProjectDir
      }
    );
  }

  // ── 6. Job summary ──────────────────────────────────────────────────────────
  writeSummary({ versionString, tag, subscriberPackageVersionId, docsVersionsError });
  console.log('\nDone.');
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/**
 * The package version already exists (and may be promoted) by now, so commits that landed on the branch
 * while it was being created must not reject the push. They are merged rather than rebased onto: the tag
 * has to stay on the source that was packaged, and release-salesforce.mjs diffs against that tag.
 */
function pushReleaseCommit(tag) {
  const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: sfdxProjectDir, encoding: 'utf8' }).trim();
  for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt++) {
    try {
      if (attempt > 1) {
        console.log('Push failed. Merging the latest branch changes and trying again...');
        git(['fetch', 'origin', branch]);
        git(['merge', '-m', `chore: merge ${branch} into release ${tag}`, 'FETCH_HEAD']);
      }
      git(['push', '--atomic', 'origin', `HEAD:refs/heads/${branch}`, `refs/tags/${tag}`]);
      return;
    } catch (error) {
      console.error(error.message);
    }
  }
  fail(
    `Could not push ${tag} to ${branch}. The package version already exists, so do not re-run this workflow: ` +
      'commit the sfdx-project.json bump, tag it and create the GitHub release by hand.'
  );
}

function installUrl(subscriberPackageVersionId) {
  return `https://login.salesforce.com/packaging/installPackage.apexp?p0=${subscriberPackageVersionId}`;
}

function installationKeyNote(installTarget = ' this package') {
  return requiresInstallationKey
    ? `An installation key is required to install${installTarget}.`
    : `No installation key is required to install${installTarget}.`;
}

function releaseNotes({ versionString, subscriberPackageVersionId }) {
  return [
    `**Version:** ${versionString}`,
    `**Status:** ${promote ? 'Released (installable in production orgs)' : 'Beta (scratch/sandbox only)'}`,
    `**Package version id:** \`${subscriberPackageVersionId}\``,
    '',
    `**Install:** ${installUrl(subscriberPackageVersionId)}`,
    '',
    installationKeyNote()
  ].join('\n');
}

function writeSummary({ versionString, tag, subscriberPackageVersionId, docsVersionsError }) {
  const lines = [
    `## 🚀 ${summaryTitle}`,
    '',
    `| Field | Value |`,
    `|-------|-------|`,
    `| Version | \`${versionString}\` |`,
    `| Bump | \`${bump}\` |`,
    `| Status | ${promote ? '✅ Released' : '🧪 Beta'} |`,
    `| Tag | [${tag}](https://github.com/${repo}/releases/tag/${tag}) |`,
    `| Package version id | \`${subscriberPackageVersionId}\` |`,
    '',
    `**Install URL:** ${installUrl(subscriberPackageVersionId)}`,
    '',
    `> ${installationKeyNote('')}`,
    '',
    ...(docsVersionsError
      ? [
          `> ⚠️ The docs version list was not updated: ${docsVersionsError}`,
          `> Run \`node apps-sfdx/scripts/sfdx/docs-package-versions.mjs${packageKey === 'canvas' ? '' : ` ${packageKey}`}\` and commit the result.`,
          ''
        ]
      : [])
  ];
  const summary = lines.join('\n');
  console.log(`\n${summary}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }
}

/** Parse `X.Y.Z.NEXT` (or `X.Y.Z`) and return the bumped components. */
function nextVersion(versionNumber, bumpType) {
  const [major, minor, patch] = versionNumber.split('.').map((part) => Number.parseInt(part, 10));
  if ([major, minor, patch].some((part) => Number.isNaN(part))) {
    fail(`Could not parse versionNumber "${versionNumber}". Expected "X.Y.Z.NEXT".`);
  }
  switch (bumpType) {
    case 'major':
      return { major: major + 1, minor: 0, patch: 0 };
    case 'minor':
      return { major, minor: minor + 1, patch: 0 };
    default:
      return { major, minor, patch: patch + 1 };
  }
}

function git(args) {
  exec('git', args, { cwd: sfdxProjectDir });
}

/** Run an `sf` command and return its stdout (used for `--json` output). */
function captureSf(args) {
  try {
    return execFileSync('sf', args, {
      cwd: sfdxProjectDir,
      encoding: 'utf8',
      stdio: ['inherit', 'pipe', 'inherit'],
      maxBuffer: 64 * 1024 * 1024
    });
  } catch (error) {
    // sf emits the JSON error payload on stdout even on failure
    const details = error.stdout || error.message;
    fail(`sf ${args[0]} ${args[1]} failed:\n${details}`);
  }
}

function exec(command, args, options = {}) {
  execFileSync(command, args, { stdio: 'inherit', maxBuffer: 64 * 1024 * 1024, ...options });
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    fail(`Missing required environment variable: ${name}`);
  }
  return value;
}

function fail(message) {
  console.error(`\nError: ${message}`);
  process.exit(1);
}
