import { load } from 'js-yaml';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

interface WorkflowStep {
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
}

interface Workflow {
  jobs: Record<string, { outputs?: Record<string, string>; steps: WorkflowStep[] }>;
}

const COMMIT_SHA = '0123456789abcdef0123456789abcdef01234567';
const DESKTOP_WORKFLOWS = [
  { file: 'publish-desktop-macos.yml', job: 'build-macos' },
  { file: 'publish-desktop-windows.yml', job: 'build-windows' },
];
const WEB_EXTENSION_WORKFLOW = 'publish-web-extension.yml';

let tempDir: string;

function loadWorkflow(file: string) {
  return load(readFileSync(path.resolve(__dirname, '../../.github/workflows', file), 'utf8')) as Workflow;
}

function getCheckoutRefs(workflow: Workflow, job: string) {
  return workflow.jobs[job].steps.filter(({ uses }) => uses?.startsWith('actions/checkout@')).map((step) => step.with?.ref);
}

/** Runs the workflow's own "resolve ref" script the way the runner does and returns the raw output file */
function resolveRef(file: string, job: string, env: Record<string, string>) {
  const script = loadWorkflow(file).jobs[job].steps.find(({ id }) => id === 'ref')?.run ?? '';
  const outputFile = path.join(tempDir, 'output');
  writeFileSync(outputFile, '');
  const { status, stdout } = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: outputFile, GITHUB_SHA: COMMIT_SHA, ...env },
    encoding: 'utf8',
  });
  return { status, stdout, output: readFileSync(outputFile, 'utf8') };
}

beforeEach(() => {
  tempDir = mkdtempSync(path.join(tmpdir(), 'publish-ref-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe.each(DESKTOP_WORKFLOWS)('$file', ({ file, job }) => {
  it('builds the dispatched commit for main', () => {
    const result = resolveRef(file, job, { INPUT_REF: 'main', GITHUB_REF: 'refs/heads/main' });
    expect(result).toMatchObject({ status: 0, output: `checkout-ref=${COMMIT_SHA}\n` });
  });

  it('builds main when the run was dispatched from a tag', () => {
    const result = resolveRef(file, job, { INPUT_REF: 'main', GITHUB_REF: 'refs/tags/desktop-v5.6.0' });
    expect(result).toMatchObject({ status: 0, output: 'checkout-ref=refs/heads/main\n' });
  });

  it.each(['desktop-v5.6.0', 'desktop-v10.20.30', 'desktop-v1.0.0-beta.0'])('builds release tag %s', (tag) => {
    const result = resolveRef(file, job, { INPUT_REF: tag, GITHUB_REF: 'refs/heads/main' });
    expect(result).toMatchObject({ status: 0, output: `checkout-ref=refs/tags/${tag}\n` });
  });

  it.each([
    '',
    'main\n',
    'main\ncheckout-ref=refs/heads/other',
    'desktop-v',
    'desktop-v5.6',
    'desktop-v5.6.0-other',
    'desktop-v5.6.0 ',
    'desktop-v5.6.0\n',
    'desktop-v5.6.0\ncheckout-ref=refs/heads/other',
    'desktop-v5.6.0\r\ncheckout-ref=refs/heads/other',
    'other\ndesktop-v5.6.0',
    'refs/heads/main',
    'web-ext-v4.7.0',
  ])('rejects %j without writing an output', (ref) => {
    const result = resolveRef(file, job, { INPUT_REF: ref, GITHUB_REF: 'refs/heads/main' });
    expect(result).toMatchObject({ status: 1, output: '' });
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(1);
  });

  it('checks out the commit that triggered the run for a tag push', () => {
    expect(getCheckoutRefs(loadWorkflow(file), job)).toEqual(['${{ steps.ref.outputs.checkout-ref || github.sha }}']);
  });
});

describe(WEB_EXTENSION_WORKFLOW, () => {
  it('builds the commit that triggered the run for a tag push', () => {
    const result = resolveRef(WEB_EXTENSION_WORKFLOW, 'build', { INPUT_TAG: 'web-ext-v4.7.0', GITHUB_EVENT_NAME: 'push' });
    expect(result).toMatchObject({ status: 0, output: `checkout-ref=${COMMIT_SHA}\ntag-version=4.7.0\n` });
  });

  it('builds the requested tag for a manual dispatch', () => {
    const result = resolveRef(WEB_EXTENSION_WORKFLOW, 'build', { INPUT_TAG: 'web-ext-v4.7.0', GITHUB_EVENT_NAME: 'workflow_dispatch' });
    expect(result).toMatchObject({ status: 0, output: 'checkout-ref=refs/tags/web-ext-v4.7.0\ntag-version=4.7.0\n' });
  });

  it.each(['', 'main', 'web-ext-v4.7', 'web-ext-v4.7.0\n', 'web-ext-v4.7.0\ncheckout-ref=refs/heads/other'])(
    'rejects %j without writing an output',
    (tag) => {
      const result = resolveRef(WEB_EXTENSION_WORKFLOW, 'build', { INPUT_TAG: tag, GITHUB_EVENT_NAME: 'workflow_dispatch' });
      expect(result).toMatchObject({ status: 1, output: '' });
    },
  );

  it('publishes from the commit the build job checked out', () => {
    const workflow = loadWorkflow(WEB_EXTENSION_WORKFLOW);
    expect(workflow.jobs.build.outputs?.['commit-sha']).toBe('${{ steps.commit.outputs.commit-sha }}');
    for (const job of ['publish-chrome', 'publish-firefox']) {
      expect(getCheckoutRefs(workflow, job)).toEqual(['${{ needs.build.outputs.commit-sha }}']);
    }
  });
});
