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

it.each(['loaded', 'undone'] as const)('says that records of a lost request may be in the target org (%s)', (phase) => {
  const run = { phase, status: 'done', counts: { skipped: 2 }, skippedOutcomes: 2, targetOrgLabel: 'UAT' } as const;
  expect(describeRun(run)).toMatch(/, 2 may exist in the target org$/);
  expect(getDeleteWarning(run)).toContain('2 records may exist in UAT: the response to their request was lost.');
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

  it('warns about records that were sent and have no result yet, also after a pause', () => {
    const paused = { ...run, phase: 'loading', status: 'paused', counts: { pending: 5 } } as const;
    expect(getDeleteWarning(paused)).toBeNull();
    const warning = getDeleteWarning({ ...paused, inFlight: 5 });
    expect(warning).toContain('5 records were sent to UAT');
    expect(warning).toContain('cannot be undone after you delete this migration');
    expect(warning).toContain('may be created again by the next migration');
    expect(getDeleteWarning({ ...paused, counts: { created: 2, pending: 1 }, inFlight: 1 })).toContain('2 migrated records stay in UAT.');
  });

  it('warns when writing was interrupted before anything was counted', () => {
    expect(getDeleteWarning({ ...run, phase: 'loading', status: 'running', counts: { pending: 10 } })).toContain('interrupted');
  });
});
