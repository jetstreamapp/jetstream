import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

// Runs the real script against a local bare repository, with `sf` and `gh` replaced by stubs on PATH.
const REPO_ROOT = path.resolve(__dirname, '../..');
const VERSION_ID = '04tTESTTESTTESTTES';
let root: string;
let workDir: string;
let env: NodeJS.ProcessEnv;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
const release = (command: string, extraEnv = {}) =>
  execFileSync(process.execPath, ['apps-sfdx/scripts/sfdx/release.mjs', command], {
    cwd: workDir,
    env: { ...env, BUMP: 'patch', PROMOTE: 'true', ...extraEnv },
    encoding: 'utf8',
    stdio: 'pipe',
  });

function pushFromAnotherClone(file: string) {
  const otherClone = path.join(root, 'other');
  git(root, 'clone', '--quiet', 'origin.git', 'other');
  writeFileSync(path.join(otherClone, file), 'landed while packaging');
  git(otherClone, 'add', '.');
  git(otherClone, 'commit', '-m', 'concurrent change');
  git(otherClone, 'push', 'origin', 'main');
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'sfdx-release-'));
  workDir = path.join(root, 'work');
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, 'sf'),
    `#!/bin/sh\necho "sf $*" >> "${root}/calls"\ncase "$3" in\ncreate) echo '{"result":{"SubscriberPackageVersionId":"${VERSION_ID}"}}';;\nlist) echo '{"result":[]}';;\n*) echo '{}';;\nesac\n`,
  );
  writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "gh $1 $2 $3" >> "${root}/calls"\n`);
  chmodSync(path.join(bin, 'sf'), 0o755);
  chmodSync(path.join(bin, 'gh'), 0o755);
  env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GITHUB_OUTPUT: path.join(root, 'output'),
  };

  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', 'origin.git');
  git(root, 'clone', '--quiet', 'origin.git', 'work');
  git(workDir, 'checkout', '-B', 'main');
  mkdirSync(path.join(workDir, 'apps-sfdx/scripts'), { recursive: true });
  cpSync(path.join(REPO_ROOT, 'apps-sfdx/scripts/sfdx'), path.join(workDir, 'apps-sfdx/scripts/sfdx'), { recursive: true });
  writeFileSync(
    path.join(workDir, 'apps-sfdx/sfdx-project.json'),
    JSON.stringify({ packageDirectories: [{ package: 'Jetstream for Salesforce', versionNumber: '1.0.0.NEXT' }] }),
  );
  mkdirSync(path.join(workDir, 'apps/docs/src/data'), { recursive: true });
  writeFileSync(path.join(workDir, 'apps/docs/src/data/managed-package-versions.json'), '[]\n');
  git(workDir, 'add', '.');
  git(workDir, 'commit', '-m', 'initial');
  git(workDir, 'push', 'origin', 'main');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it('creates the version without touching git, then publishes it with the id from the first command', () => {
  release('create', { SFDX_INSTALLATION_PASSWORD: 'key' });
  expect(readFileSync(path.join(root, 'output'), 'utf8')).toBe(`package-version-id=${VERSION_ID}\n`);
  expect(git(workDir, 'tag')).toBe('');

  release('publish', { PACKAGE_VERSION_ID: VERSION_ID });
  const calls = readFileSync(path.join(root, 'calls'), 'utf8');
  expect(calls).toContain(`sf package version promote --package ${VERSION_ID}`);
  expect(calls).toContain('gh release create salesforce-v1.0.1');
  expect(git(path.join(root, 'origin.git'), 'rev-parse', 'main')).toBe(git(workDir, 'rev-parse', 'salesforce-v1.0.1'));
});

it('still publishes when the branch moved, keeping the tag on the packaged source', () => {
  release('create', { SFDX_INSTALLATION_PASSWORD: 'key' });
  pushFromAnotherClone('landed.txt');
  release('publish', { PACKAGE_VERSION_ID: VERSION_ID });

  const origin = path.join(root, 'origin.git');
  expect(git(origin, 'show', 'main:landed.txt')).toBe('landed while packaging');
  expect(JSON.parse(git(origin, 'show', 'main:apps-sfdx/sfdx-project.json')).packageDirectories[0].versionNumber).toBe('1.0.1.NEXT');
  expect(git(origin, 'merge-base', 'main', 'salesforce-v1.0.1')).toBe(git(origin, 'rev-parse', 'salesforce-v1.0.1'));
  expect(git(origin, 'ls-tree', '-r', '--name-only', 'salesforce-v1.0.1')).not.toContain('landed.txt');
});

it('fails without creating a GitHub release when the push cannot succeed', () => {
  release('create', { SFDX_INSTALLATION_PASSWORD: 'key' });
  git(workDir, 'remote', 'set-url', 'origin', path.join(root, 'missing.git'));
  expect(() => release('publish', { PACKAGE_VERSION_ID: VERSION_ID })).toThrow(/do not re-run this workflow/);
  expect(readFileSync(path.join(root, 'calls'), 'utf8')).not.toContain('gh release');
});
