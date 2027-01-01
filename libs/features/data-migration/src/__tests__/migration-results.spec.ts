import type { ErrorGroup, LedgerRecord, LoadPreview, PreviewSample } from '@jetstream/data-migration-engine';
import { getErrorGroupKey, normalizeRecipe } from '@jetstream/data-migration-engine';
import { describe, expect, it } from 'vitest';
import { canCreateRecord, canUpdateMatch, getDecisionReason, getSingleMatches } from '../migration-decision-utils';
import { prepareResultsDownload, prepareVerifyDownload } from '../migration-downloads';
import { loadErrorRows } from '../migration-error-rows';
import { countChangedOptions, getPreviewKey, getStartBlockedReason } from '../migration-review-utils';
import { countLookupErrors, countRetryable, getRunActions, getRunHeading } from '../migration-run-actions';
import { toCreateGrid } from '../MigrationPreviewModal';

const recipe = normalizeRecipe({
  id: 'recipe',
  name: 'Recipe',
  roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [] }],
  objects: {
    Account: { writeMode: 'update' },
    Contact: { writeMode: 'upsert' },
    Case: { writeMode: 'create' },
    Lead: { writeMode: 'useExisting' },
  },
});

function buildRecord(sourceId: string, values: Partial<LedgerRecord> = {}): LedgerRecord {
  return {
    sourceId,
    sobject: 'Contact',
    chunk: 0,
    row: 0,
    name: sourceId,
    state: 'failed',
    action: 'insert',
    targetId: null,
    attempts: 1,
    ...values,
  };
}

function buildGroup(values: Partial<ErrorGroup>): ErrorGroup {
  return {
    key: 'key',
    sobject: 'Contact',
    code: 'CODE',
    message: '',
    fields: [],
    count: 1,
    samples: [],
    isLookupUpdate: false,
    isBlocked: false,
    ...values,
  };
}

describe('preview key', () => {
  it('ignores how records are sent and changes with what is written', () => {
    const key = getPreviewKey(recipe);
    const withOptions = (options: Partial<typeof recipe.options>) =>
      getPreviewKey({ ...recipe, options: { ...recipe.options, ...options } });
    expect(withOptions({ canary: true, batchSize: 10, bulkSerial: true, allowDuplicates: true, runAssignmentRules: true })).toBe(key);
    expect(withOptions({ writeOrphans: true })).not.toBe(key);
    expect(getPreviewKey({ ...recipe, objects: {} })).not.toBe(key);
  });

  it('counts assignment rules only where they apply', () => {
    const options = { ...recipe.options, runAssignmentRules: true, batchSize: 50, canary: true };
    expect(countChangedOptions(options, ['Account'])).toBe(1);
    expect(countChangedOptions(options, ['Account', 'Lead'])).toBe(2);
  });

  it('blocks the start only for an incomplete lookup setting', () => {
    const issue = { sobject: 'User', field: '', label: 'User', message: '' };
    expect(getStartBlockedReason([{ ...issue, kind: 'requiredBlank' }])).toBeNull();
    expect(getStartBlockedReason([{ ...issue, kind: 'policyIncomplete' }])).toContain('User');
  });
});

describe('run actions', () => {
  const approved = { approvedReview: 1, review: { id: 1, state: 'outdated', settingsKey: '' } } as const;
  const loaded = { ...approved, phase: 'loaded', status: 'done' } as const;
  const paused = { ...approved, phase: 'loading', status: 'paused' } as const;

  it('offers one next step', () => {
    expect(getRunActions({ run: loaded, totals: { created: 5 }, retryableLookups: 0 }).primary).toBeNull();
    expect(getRunActions({ run: loaded, totals: { failed: 2, blocked: 1 }, retryableLookups: 1 })).toEqual({
      primary: 'retry',
      alsoRetry: false,
    });
    expect(getRunActions({ run: loaded, totals: { created: 2 }, retryableLookups: 1 }).primary).toBe('retryLookups');
    expect(getRunActions({ run: paused, totals: { pending: 800, failed: 2 }, retryableLookups: 0 })).toEqual({
      primary: 'continue',
      alsoRetry: true,
    });
    expect(getRunActions({ run: paused, totals: { created: 2 }, retryableLookups: 0 })).toEqual({ primary: 'continue', alsoRetry: false });
  });

  it('counts only what a retry can change', () => {
    const totals = { unknown: 1, blocked: 3 };
    expect(getRunActions({ run: loaded, totals, retryableLookups: 0, waiting: 3 })).toEqual({ primary: 'decide', alsoRetry: false });
    expect(getRunActions({ run: loaded, totals: { ...totals, failed: 1 }, retryableLookups: 0, waiting: 3 }).primary).toBe('retry');
    expect(getRunActions({ run: loaded, totals: { blocked: 3 }, retryableLookups: 0, waiting: 3 }).primary).toBeNull();
    expect(getRunActions({ run: paused, totals, retryableLookups: 0, waiting: 3 })).toEqual({ primary: 'continue', alsoRetry: false });
    expect(countRetryable({ failed: 2, blocked: 3 }, 1)).toBe(4);
  });

  it('sends changed settings back to the review instead of writing', () => {
    const run = { ...paused, needsReview: true };
    expect(getRunActions({ run, totals: { pending: 8, failed: 2 }, retryableLookups: 1 })).toEqual({ primary: 'review', alsoRetry: false });
  });

  it('asks for a review only while something can still be written', () => {
    const run = { ...loaded, needsReview: true };
    const situation = { run, totals: { created: 3 }, retryableLookups: 0 };
    expect(getRunActions({ ...situation, canStillWrite: false }).primary).toBeNull();
    expect(getRunActions({ ...situation, canStillWrite: true }).primary).toBe('review');
    // Not known yet
    expect(getRunActions(situation).primary).toBe('review');
    expect(getRunActions({ ...situation, totals: { failed: 1 }, canStillWrite: false }).primary).toBe('review');
    expect(getRunActions({ ...situation, retryableLookups: 1, canStillWrite: false }).primary).toBe('review');
    expect(getRunActions({ ...situation, totals: { blocked: 1 }, waiting: 1, canStillWrite: true }).primary).toBe('review');
  });

  it('does not write what was compared again but not approved', () => {
    const review = { ...approved.review, id: 2 };
    expect(getRunActions({ run: { ...loaded, review }, totals: { failed: 2 }, retryableLookups: 0 }).primary).toBe('review');
    // Looking at the review of a finished migration leaves nothing to approve
    expect(getRunActions({ run: { ...loaded, review }, totals: { created: 2 }, retryableLookups: 0 }).primary).toBeNull();
  });

  it('never loses the way to finish an undo', () => {
    const run = { phase: 'undoing', status: 'idle' } as const;
    expect(getRunActions({ run, totals: { undone: 4, undoFailed: 1, unknown: 1 }, retryableLookups: 0 }).primary).toBe('continueUndo');
    expect(getRunActions({ run, totals: { undone: 4, unknown: 1 }, retryableLookups: 0 }).primary).toBeNull();
    expect(getRunActions({ run, totals: { undone: 4, skipped: 1, pending: 3 }, retryableLookups: 0 }).primary).toBe('finishUndo');
  });

  it('does not count a lookup someone changed as retryable', () => {
    const groups = [
      buildGroup({ isLookupUpdate: true, count: 3 }),
      buildGroup({ isLookupUpdate: true, count: 2, code: 'CHANGED_MEANWHILE' }),
      buildGroup({ count: 9 }),
    ];
    expect(countLookupErrors(groups)).toEqual({ total: 5, retryable: 3 });
  });

  it('names what happened to a run that stopped', () => {
    expect(getRunHeading({ run: { phase: 'loading', status: 'failed' }, totals: { pending: 1 } })).toBe('Stopped');
    expect(getRunHeading({ run: { phase: 'loading', status: 'running' }, totals: { pending: 1 } })).toBe('Interrupted');
    expect(getRunHeading({ run: { phase: 'loaded', status: 'done' }, totals: { failed: 1 } })).toBe('Results');
    expect(getRunHeading({ run: { phase: 'undoing', status: 'idle' }, totals: {} })).toBe('Undo not finished');
  });
});

describe('decisions', () => {
  it('only offers what the write mode and the situation allow', () => {
    expect(canCreateRecord(recipe, buildRecord('1', { sobject: 'Account', state: 'needsDecision' }))).toBe(false);
    expect(canCreateRecord(recipe, buildRecord('1', { state: 'needsDecision' }))).toBe(true);
    expect(canCreateRecord(recipe, buildRecord('1', { state: 'unknown', action: 'update' }))).toBe(false);
    expect(canUpdateMatch(recipe, buildRecord('1', { sobject: 'Lead' }))).toBe(false);
    expect(canUpdateMatch(recipe, buildRecord('1'))).toBe(true);
  });

  it('needs exactly one match for each of several records', () => {
    const one = buildRecord('1', { candidateTargetIds: ['a'] });
    expect(getSingleMatches([one, buildRecord('2', { candidateTargetIds: ['b'] })])).toEqual(['a', 'b']);
    expect(getSingleMatches([one, buildRecord('2', { candidateTargetIds: ['b', 'c'] })])).toBeNull();
    expect(getSingleMatches([one, buildRecord('2')])).toBeNull();
  });
});

describe('error records', () => {
  const required = { code: 'REQUIRED', message: 'Missing' };
  const records = [
    buildRecord('1', { error: required }),
    buildRecord('2', { error: { code: 'OTHER', message: 'Other' } }),
    buildRecord('3', { state: 'blocked', error: { code: 'BLOCKED', message: 'Waiting' } }),
    buildRecord('4', { state: 'created', patchError: required, pendingPatch: ['ReportsToId'] }),
    buildRecord('5', { error: required }),
  ];
  const matches = (record: LedgerRecord, filter: { states?: string[]; sobject?: string; hasPendingPatch?: boolean }) =>
    (!filter.states || filter.states.includes(record.state)) &&
    (!filter.sobject || filter.sobject === record.sobject) &&
    (!filter.hasPendingPatch || !!record.pendingPatch?.length);
  const ledger: Parameters<typeof loadErrorRows>[0] = {
    getRecordPage: async (filter, offset, limit) => records.filter((record) => matches(record, filter)).slice(offset, offset + limit),
    iterateRecords: async (filter, onPage) => {
      for (const record of records.filter((item) => matches(item, filter))) {
        await onPage([record]);
      }
    },
  };
  const load = async (selection: Parameters<typeof loadErrorRows>[1], limit = 10) =>
    (await loadErrorRows(ledger, selection, { sobjects: ['Contact'], hasLookupErrors: true, limit })).map(({ record }) => record.sourceId);

  it('lists everything, one error or the blocked records', async () => {
    const group = { kind: 'group', sobject: 'Contact' } as const;
    expect(await load({ kind: 'all' })).toEqual(['1', '2', '3', '5', '4']);
    expect(await load({ kind: 'blocked' })).toEqual(['3']);
    expect(await load({ ...group, isLookupUpdate: false, key: getErrorGroupKey('Contact', required, false) })).toEqual(['1', '5']);
    expect(await load({ ...group, isLookupUpdate: true, key: getErrorGroupKey('Contact', required, true) })).toEqual(['4']);
  });

  it('keeps to the limit', async () => {
    expect(
      await load({ kind: 'group', sobject: 'Contact', isLookupUpdate: false, key: getErrorGroupKey('Contact', required, false) }, 1),
    ).toEqual(['1']);
    expect(await load({ kind: 'all' }, 4)).toEqual(['1', '2', '3', '5']);
  });
});

it('shows new records with a column per field', () => {
  const sample = (sourceId: string, changes: PreviewSample['changes'], notes: string[] = []): PreviewSample => ({
    sourceId,
    name: `Record ${sourceId}`,
    targetId: null,
    notes,
    changes,
  });
  const { columns, rows } = toCreateGrid([
    sample('1', [{ field: 'Name', from: null, to: 'Acme' }]),
    sample('2', [{ field: 'Phone', from: null, to: '555' }], ['Owner replaced']),
  ] satisfies LoadPreview['samples']['insert']);
  expect(columns.map(({ label }) => label)).toEqual(['Record', 'Notes', 'Name', 'Phone']);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ name: 'Record 1', field_Name: 'Acme', field_Phone: '' });
});

it('downloads missing records together with the differences', () => {
  const download = prepareVerifyDownload(
    {
      checked: 2,
      total: 2,
      missing: 1,
      mismatchCount: 1,
      parentsKept: 0,
      missingRecords: [{ sobject: 'Account', sourceId: 's1', targetId: 't1', name: 'Acme' }],
      mismatches: [{ sobject: 'Account', sourceId: 's2', targetId: 't2', field: 'Phone', expected: '1', actual: null }],
    },
    'Run',
  );
  expect(download.kind === 'rows' && download.rows.map(({ Result, Name, Field }) => [Result, Name, Field])).toEqual([
    ['Record missing', 'Acme', ''],
    ['Value different', '', 'Phone'],
  ]);
});

it('downloads the results as the engine gives them out, not as they are stored', async () => {
  const result = { sobject: 'Contact', sourceId: 's1', name: 'Masked', state: 'created', targetId: 't1' };
  const controller = {
    iterateResults: async (onPage: (rows: unknown[]) => Promise<void>) =>
      onPage([{ ...result, matchedBy: '', errorCode: '', errorMessage: '', notes: '' }]),
    ledger: {
      iterateRecords: async () => {
        throw new Error('read directly');
      },
    },
  } as unknown as Parameters<typeof prepareResultsDownload>[0];
  const download = await prepareResultsDownload(controller, 'Run', 1, { created: 'Inserted' });
  expect(download.kind === 'rows' && download.rows).toEqual([expect.objectContaining({ Name: 'Masked', Status: 'Inserted' })]);
});

describe('getDecisionReason', () => {
  const lost = {
    state: 'unknown',
    action: 'insert',
    error: { code: 'UNKNOWN_OUTCOME', message: 'Create it, or skip it.' },
  } as LedgerRecord;

  it('only names what can be done while undoing', () => {
    expect(getDecisionReason(lost)).toBe('Create it, or skip it.');
    expect(getDecisionReason({ ...lost, insertedCandidateIds: ['a'] }, true)).toContain('Match it');
    expect(getDecisionReason({ ...lost, insertedCandidateIds: [] }, true)).toContain('delete it there');
    expect(getDecisionReason({ ...lost, action: 'update' }, true)).toContain('may have been updated');
    const failed = { ...lost, state: 'undoFailed', error: { code: 'X', message: 'Still used' } } as LedgerRecord;
    expect(getDecisionReason(failed, true)).toBe('Still used');
  });
});
