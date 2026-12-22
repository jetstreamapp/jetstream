import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchWorkflow, getRunMismatches } from '../lib/workflow-dispatch.mjs';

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
