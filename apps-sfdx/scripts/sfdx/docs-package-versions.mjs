#!/usr/bin/env node

/**
 * Regenerates the list of released managed package versions shown on the docs site
 * (apps/docs/docs/getting-started/managed-package).
 *
 * Two packages are supported (see DOCS_PACKAGES): `canvas` (Jetstream for Salesforce) and `eca`
 * (Jetstream External Connected Apps), each with its own data file. The Dev package is never released
 * to customers, so it has no list.
 *
 * The Dev Hub is the source of truth, so the whole file is rebuilt from `sf package version list`
 * on every run rather than appended to. That keeps the docs correct after a failed release, a
 * manual promote, or a release cut from a hotfix branch.
 *
 * Only released (promoted) versions are listed: beta versions cannot be installed in production orgs.
 *
 * Run directly to refresh a file without cutting a release (the package defaults to `canvas`):
 *   node apps-sfdx/scripts/sfdx/docs-package-versions.mjs [canvas|eca]
 * This uses the default Dev Hub, or set SF_TARGET_DEV_HUB to pick one.
 *
 * Uses only Node built-ins so CI does not need to install apps-sfdx dependencies.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const sfdxProjectDir = path.resolve(scriptDir, '../..');

const docsDataDir = path.resolve(sfdxProjectDir, '../apps/docs/src/data');

/** Package name in sfdx-project.json and the docs data file that lists its released versions. */
export const DOCS_PACKAGES = {
  canvas: {
    packageName: 'Jetstream for Salesforce',
    versionsFile: path.join(docsDataDir, 'managed-package-versions.json')
  },
  eca: {
    packageName: 'Jetstream External Connected Apps',
    versionsFile: path.join(docsDataDir, 'eca-package-versions.json')
  }
};

export function getDocsPackage(packageKey) {
  const docsPackage = DOCS_PACKAGES[packageKey];
  if (!docsPackage) {
    throw new Error(`Unknown package "${packageKey}". Expected one of: ${Object.keys(DOCS_PACKAGES).join(', ')}.`);
  }
  return docsPackage;
}

/** True when the data file is currently an empty list, i.e. the package has never had a released version. */
function isVersionsFileEmpty(versionsFile) {
  try {
    const current = JSON.parse(readFileSync(versionsFile, 'utf8'));
    return Array.isArray(current) && current.length === 0;
  } catch {
    return false;
  }
}

/**
 * Fetches the released versions of the package from the Dev Hub, newest first.
 * Throws if the Dev Hub cannot be queried or returns nothing, so a bad response never empties the docs.
 * `allowEmpty` is only for a package that has never been released, where nothing is a correct answer.
 */
export function fetchReleasedPackageVersions(packageName, { allowEmpty = false } = {}) {
  const stdout = execFileSync('sf', ['package', 'version', 'list', '--packages', packageName, '--released', '--json'], {
    cwd: sfdxProjectDir,
    encoding: 'utf8',
    stdio: ['inherit', 'pipe', 'inherit'],
    maxBuffer: 64 * 1024 * 1024
  });
  const packageVersions = JSON.parse(stdout)?.result;
  if (!Array.isArray(packageVersions) || (packageVersions.length === 0 && !allowEmpty)) {
    throw new Error(`No released versions returned for package "${packageName}".`);
  }

  return packageVersions
    .filter(({ IsReleased, SubscriberPackageVersionId }) => IsReleased && SubscriberPackageVersionId)
    .sort(
      (versionA, versionB) =>
        versionB.MajorVersion - versionA.MajorVersion ||
        versionB.MinorVersion - versionA.MinorVersion ||
        versionB.PatchVersion - versionA.PatchVersion ||
        versionB.BuildNumber - versionA.BuildNumber
    )
    .map(({ MajorVersion, MinorVersion, PatchVersion, SubscriberPackageVersionId, CreatedDate }) => ({
      version: `${MajorVersion}.${MinorVersion}.${PatchVersion}`,
      packageVersionId: SubscriberPackageVersionId,
      // CreatedDate is "YYYY-MM-DD HH:mm"; the docs only show the day
      releaseDate: String(CreatedDate).slice(0, 10)
    }));
}

/**
 * Rebuilds the docs data file for `packageKey` ("canvas" or "eca") and returns the versions written.
 * The empty-response protection stays on once a package has any released version: it is only relaxed while the
 * file is still `[]`, which is the state of a package that has not shipped yet.
 */
export function writeDocsPackageVersions(packageKey) {
  const { packageName, versionsFile } = getDocsPackage(packageKey);
  const versions = fetchReleasedPackageVersions(packageName, { allowEmpty: isVersionsFileEmpty(versionsFile) });
  writeFileSync(versionsFile, `${JSON.stringify(versions, null, 2)}\n`);
  return versions;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const packageKey = process.argv[2] ?? 'canvas';
  try {
    const versions = writeDocsPackageVersions(packageKey);
    console.log(`Wrote ${versions.length} released version(s) to ${getDocsPackage(packageKey).versionsFile}`);
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
}
