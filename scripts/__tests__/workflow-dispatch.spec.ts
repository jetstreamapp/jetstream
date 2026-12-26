import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  dispatchWorkflow,
  fetchReleaseTag,
  findPublishRun,
  getPublishRunMismatches,
  getReleaseTagMismatches,
  getRunMismatches,
  selectPublishRun,
} from '../lib/workflow-dispatch.mjs';

describe('dispatchWorkflow', () => {
  let fakeBin: string;

  function installFakeGh(response: string) {
    const file = path.join(fakeBin, 'gh');
    writeFileSync(file, `#!/bin/sh\necho "$@" > "${fakeBin}/args"\ncat > "${fakeBin}/stdin"\nprintf '%s' '${response}'\n`);
    chmodSync(file, 0o755);
  }

  beforeEach(() => {
    fakeBin = mkdtempSync(path.join(tmpdir(), 'fake-gh-'));
    vi.stubEnv('PATH', `${fakeBin}:${process.env.PATH}`);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(fakeBin, { recursive: true, force: true });
  });

  const dispatch = { repo: 'owner/repo', workflow: 'release.yml', ref: 'main', inputs: { bump: 'patch' } };

  it('returns the run id GitHub reports for this dispatch', async () => {
    installFakeGh('{"workflow_run_id": 12345}');

    await expect(dispatchWorkflow(dispatch)).resolves.toBe('12345');

    expect(readFileSync(path.join(fakeBin, 'args'), 'utf8')).toContain('repos/owner/repo/actions/workflows/release.yml/dispatches');
    expect(JSON.parse(readFileSync(path.join(fakeBin, 'stdin'), 'utf8'))).toEqual({
      ref: 'main',
      inputs: { bump: 'patch' },
      return_run_details: true,
    });
  });

  it.each(['', '{}'])('returns null when GitHub does not identify the run (response: "%s")', async (response) => {
    installFakeGh(response);
    await expect(dispatchWorkflow(dispatch)).resolves.toBeNull();
  });
});

describe('getRunMismatches', () => {
  const expected = { actorLogin: 'operator', headSha: 'a'.repeat(40) };
  const run = { event: 'workflow_dispatch', actor: { login: 'operator' }, head_sha: expected.headSha };

  it('accepts the run that was confirmed', () => {
    expect(getRunMismatches(run, expected)).toEqual([]);
  });

  it.each([
    ['event', { event: 'push' }],
    ['actor', { actor: { login: 'someone-else' } }],
    ['missing actor', { actor: null }],
    ['commit', { head_sha: 'b'.repeat(40) }],
  ])('rejects a run with a different %s', (_label, overrides) => {
    expect(getRunMismatches({ ...run, ...overrides }, expected)).toHaveLength(1);
  });
});

describe('fetchReleaseTag', () => {
  let fakeBin: string;

  function installFakeGh(repository: object) {
    const file = path.join(fakeBin, 'gh');
    writeFileSync(path.join(fakeBin, 'graphql.json'), JSON.stringify({ data: { repository } }));
    writeFileSync(
      file,
      `#!/bin/sh
case "$2" in
  graphql) cat "${fakeBin}/graphql.json" ;;
  repos/owner/repo/compare/base...commit) echo '{"status":"ahead","files":[]}' ;;
  repos/owner/repo/compare/commit...refs/heads/hotfix/fix) echo '{"status":"identical"}' ;;
  *) echo "unexpected: $2" >&2; exit 1 ;;
esac
`,
    );
    chmodSync(file, 0o755);
  }

  beforeEach(() => {
    fakeBin = mkdtempSync(path.join(tmpdir(), 'fake-gh-'));
    vi.stubEnv('PATH', `${fakeBin}:${process.env.PATH}`);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(fakeBin, { recursive: true, force: true });
  });

  const options = { repo: 'owner/repo', tag: 'desktop-v5.5.0', baseSha: 'base', releaseRef: 'hotfix/fix' };

  it.each([
    ['an annotated tag', { oid: 'tag-object', target: { oid: 'commit' } }],
    ['a lightweight tag', { oid: 'commit' }],
  ])('resolves the commit of %s', async (_label, target) => {
    installFakeGh({ tag: { target }, branch: null });

    await expect(fetchReleaseTag(options)).resolves.toEqual({
      commitSha: 'commit',
      hasSameNamedBranch: false,
      statusFromBase: 'ahead',
      changedFiles: [],
      releaseRefStatus: 'identical',
    });
  });

  it('reports a branch with the same name', async () => {
    installFakeGh({ tag: { target: { oid: 'commit' } }, branch: { name: options.tag } });
    await expect(fetchReleaseTag(options)).resolves.toMatchObject({ hasSameNamedBranch: true });
  });

  it('fails when only a branch has the name', async () => {
    installFakeGh({ tag: null, branch: { name: options.tag } });
    await expect(fetchReleaseTag(options)).rejects.toThrow('tag desktop-v5.5.0 was not found');
  });
});

describe('getReleaseTagMismatches', () => {
  const desktopFile = 'apps/jetstream-desktop/package.json';
  const versionBump = (filename: string, from: string, to: string) => ({
    filename,
    status: 'modified',
    patch: `@@ -1,5 +1,5 @@\n {\n   "name": "jetstream",\n-  "version": "${from}",\n+  "version": "${to}",\n   "private": true`,
  });
  const expected = {
    version: '5.5.0',
    versionFile: desktopFile,
    versionFiles: ['package.json', desktopFile],
    releaseRef: 'main',
  };
  const releaseTag = {
    commitSha: 'a'.repeat(40),
    hasSameNamedBranch: false,
    statusFromBase: 'ahead',
    changedFiles: [versionBump(desktopFile, '5.4.1', '5.5.0')],
    releaseRefStatus: 'identical',
  };

  it('accepts a single version bump', () => {
    expect(getReleaseTagMismatches(releaseTag, expected)).toEqual([]);
  });

  it('accepts stacked version bumps with later commits on the branch', () => {
    const changedFiles = [versionBump('package.json', '11.6.3', '11.7.0'), ...releaseTag.changedFiles];
    expect(getReleaseTagMismatches({ ...releaseTag, changedFiles, releaseRefStatus: 'ahead' }, expected)).toEqual([]);
  });

  const scriptChange = { filename: 'package.json', status: 'modified', patch: '@@ -1 +1 @@\n-  "build": "a",\n+  "build": "b",' };

  it.each([
    ['a branch has the same name', { hasSameNamedBranch: true }],
    ['it does not descend from the released commit', { statusFromBase: 'diverged' }],
    ['it is not on the release branch', { releaseRefStatus: 'diverged' }],
    ['it is ahead of the release branch', { releaseRefStatus: 'behind' }],
    ['another file changed', { changedFiles: [...releaseTag.changedFiles, versionBump('libs/other/package.json', '1.0.0', '1.0.1')] }],
    ['a version file has other changes', { changedFiles: [...releaseTag.changedFiles, scriptChange] }],
    ['a changed file has no patch', { changedFiles: [...releaseTag.changedFiles, { filename: 'package.json', status: 'modified' }] }],
    ['a different version is set', { changedFiles: [versionBump(desktopFile, '5.4.1', '5.4.2')] }],
    ['only another application was bumped', { changedFiles: [versionBump('package.json', '5.4.1', '5.5.0')] }],
  ])('rejects the tag when %s', (_label, overrides) => {
    expect(getReleaseTagMismatches({ ...releaseTag, ...overrides }, expected)).toHaveLength(1);
  });
});

describe('publish run matching', () => {
  const expected = { tag: 'desktop-v5.5.0', commitSha: 'a'.repeat(40), actorLogin: 'release-app[bot]' };
  const run = { id: 1, event: 'push', actor: { login: expected.actorLogin }, head_branch: expected.tag, head_sha: expected.commitSha };
  const select = (runs: object[], tagMismatches: string[] = []) => selectPublishRun(runs, { ...expected, tagMismatches });

  it('accepts the run the tag triggered', () => {
    expect(getPublishRunMismatches(run, expected)).toEqual([]);
    expect(select([run])).toEqual({ run, rejected: [] });
  });

  it.each([
    ['event', { event: 'workflow_dispatch' }],
    ['actor', { actor: { login: 'someone-else' } }],
    ['missing actor', { actor: null }],
    ['ref name', { head_branch: 'main' }],
    ['commit', { head_sha: 'b'.repeat(40) }],
  ])('rejects a run with a different %s', (_label, overrides) => {
    const otherRun = { ...run, ...overrides };
    const mismatches = getPublishRunMismatches(otherRun, expected);
    expect(mismatches).toHaveLength(1);
    expect(select([otherRun])).toEqual({ run: null, rejected: [{ run: otherRun, mismatches }] });
  });

  it('picks the matching run even when a newer run has the same ref name', () => {
    const newerRun = { ...run, id: 2, head_sha: 'b'.repeat(40) };
    expect(select([newerRun, run]).run).toBe(run);
  });

  it('picks nothing when several runs match', () => {
    const { run: selected, rejected } = select([{ ...run, id: 2 }, run]);
    expect(selected).toBeNull();
    expect(rejected.map(({ mismatches }) => mismatches.length)).toEqual([1, 1]);
  });

  it('picks nothing when the tag does not match the release', () => {
    expect(select([run], ['a branch has the same name as the tag'])).toEqual({
      run: null,
      rejected: [{ run, mismatches: ['a branch has the same name as the tag'] }],
    });
  });

  it('picks nothing when there are no runs', () => {
    expect(select([])).toEqual({ run: null, rejected: [] });
  });
});

describe('findPublishRun', () => {
  const tag = 'desktop-v5.5.0';
  const versionFile = 'apps/jetstream-desktop/package.json';
  const options = {
    repo: 'owner/repo',
    workflow: 'publish.yml',
    tag,
    version: '5.5.0',
    versionFile,
    versionFiles: [versionFile],
    baseSha: 'base',
    releaseRef: 'main',
    actorLogin: 'release-app[bot]',
    attempts: 2,
    delayMs: 0,
  };
  const run = { id: 1, event: 'push', actor: { login: options.actorLogin }, head_branch: tag, head_sha: 'commit' };
  let fakeBin: string;

  function installFakeGh({ runs = [run], statusFromBase = 'ahead', failingCalls = 0, tagExists = true } = {}) {
    const patch = '-  "version": "5.4.1",\n+  "version": "5.5.0",';
    const responses = {
      runs: { workflow_runs: runs },
      tag: { data: { repository: { tag: tagExists ? { target: { oid: 'commit' } } : null, branch: null } } },
      fromBase: { status: statusFromBase, files: [{ filename: versionFile, status: 'modified', patch }] },
      toReleaseRef: { status: 'identical' },
    };
    for (const [name, response] of Object.entries(responses)) {
      writeFileSync(path.join(fakeBin, name), JSON.stringify(response));
    }
    const file = path.join(fakeBin, 'gh');
    writeFileSync(
      file,
      `#!/bin/sh
cd "${fakeBin}"
echo call >> calls
if [ "$(wc -l < calls)" -le ${failingCalls} ]; then echo "HTTP 502" >&2; exit 1; fi
case "$*" in
  *publish.yml/runs*) cat runs ;;
  *graphql*) cat tag ;;
  *compare/base...commit*) cat fromBase ;;
  *compare/commit...refs/heads/main*) cat toReleaseRef ;;
  *) exit 1 ;;
esac
`,
    );
    chmodSync(file, 0o755);
  }

  beforeEach(() => {
    fakeBin = mkdtempSync(path.join(tmpdir(), 'fake-gh-'));
    vi.stubEnv('PATH', `${fakeBin}:${process.env.PATH}`);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(fakeBin, { recursive: true, force: true });
  });

  it('returns the run the release tag triggered', async () => {
    installFakeGh();
    await expect(findPublishRun(options)).resolves.toEqual({ run, rejected: [], tagMismatches: [], error: null });
  });

  it('retries after a failed lookup', async () => {
    installFakeGh({ failingCalls: 1 });
    await expect(findPublishRun(options)).resolves.toMatchObject({ run, error: null });
  });

  it('returns the error when every lookup fails', async () => {
    installFakeGh({ failingCalls: 100 });
    await expect(findPublishRun(options)).resolves.toMatchObject({ run: null, rejected: [], error: expect.any(Error) });
  });

  it('lists the runs for review when the tag cannot be loaded', async () => {
    installFakeGh({ tagExists: false });
    await expect(findPublishRun(options)).resolves.toMatchObject({
      run: null,
      rejected: [{ run, mismatches: ['not checked'] }],
      error: expect.any(Error),
    });
  });

  it('reports why the tag does not match, with or without runs', async () => {
    const tagMismatches = ['tagged commit is diverged relative to the released commit'];
    installFakeGh({ statusFromBase: 'diverged' });
    await expect(findPublishRun(options)).resolves.toEqual({
      run: null,
      rejected: [{ run, mismatches: tagMismatches }],
      tagMismatches,
      error: null,
    });
    installFakeGh({ statusFromBase: 'diverged', runs: [] });
    await expect(findPublishRun(options)).resolves.toEqual({ run: null, rejected: [], tagMismatches, error: null });
  });
});
