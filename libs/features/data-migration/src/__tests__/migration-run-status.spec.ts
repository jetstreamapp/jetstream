import { describeRun, getDeleteWarning } from '../migration-run-status';

describe('describeRun', () => {
  it('tells a running, an interrupted and a failed migration apart', () => {
    const run = { phase: 'loading', status: 'running', counts: {} } as const;
    expect(describeRun(run, true)).toBe('Migrating (running)');
    expect(describeRun(run)).toBe('Migrating (interrupted)');
    expect(describeRun({ ...run, status: 'failed' })).toBe('Migrating (failed)');
    expect(describeRun({ ...run, status: 'paused' })).toBe('Migrating (paused)');
  });

  it('lists what is left after it finished', () => {
    const counts = { created: 10, failed: 2, needsDecision: 1, unknown: 1 };
    expect(describeRun({ phase: 'loaded', status: 'paused', counts, lookupFailures: 3 })).toBe(
      'Finished, 1 needs decision, 2 failed, 1 outcome unknown, 3 lookup errors',
    );
  });
});

describe('getDeleteWarning', () => {
  const run = { phase: 'loaded', status: 'idle', counts: {}, targetOrgLabel: 'UAT' } as const;

  it('does not warn when nothing was written', () => {
    expect(getDeleteWarning({ ...run, phase: 'resolved', counts: { pending: 10 } })).toBeNull();
    expect(getDeleteWarning({ ...run, counts: { failed: 10 } })).toBeNull();
    expect(getDeleteWarning({ ...run, phase: 'undone', counts: { undone: 10 } })).toBeNull();
  });

  it('warns about written records', () => {
    expect(getDeleteWarning({ ...run, counts: { created: 2, updated: 1 } })).toContain('3 migrated records stay in UAT');
  });

  it('warns when only unknown outcomes are left', () => {
    expect(getDeleteWarning({ ...run, counts: { unknown: 1 } })).toContain('The outcome of 1 record is unknown');
    expect(getDeleteWarning({ ...run, phase: 'undoing', status: 'paused', counts: { undone: 5, unknown: 1 } })).toContain('unknown');
  });

  it('warns when writing was interrupted before anything was counted', () => {
    expect(getDeleteWarning({ ...run, phase: 'loading', status: 'running', counts: { pending: 10 } })).toContain('interrupted');
  });
});
