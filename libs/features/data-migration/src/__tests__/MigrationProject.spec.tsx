import type { LedgerRun, LostChoice, MigrationRecipe, RecordState } from '@jetstream/data-migration-engine';
import { normalizeRecipe } from '@jetstream/data-migration-engine';
import { ConfirmationModalPromise } from '@jetstream/ui';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { deleteReplacedRun, readRecords } from '../data/replaced-migration';
import { MigrationProject } from '../MigrationProject';
import { useMigrationRun, type MigrationRunHandle } from '../useMigrationRun';

vi.hoisted(() => {
  // The `@jetstream/ui` barrel reads `ResizeObserver` while it is being evaluated
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

vi.mock('@jetstream/ui', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ConfirmationModalPromise: vi.fn(async () => false),
}));
vi.mock('@jetstream/ui-core', () => ({ ConfirmPageChange: () => null, OrgLabelBadge: () => null }));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return { applicationCookieState: atom({ defaultApiVersion: 'v68.0' }) };
});
vi.mock('../useMigrationRun', () => ({ useMigrationRun: vi.fn() }));
vi.mock('../useMigrationDownload', () => ({
  useMigrationDownload: () => ({ openDownload: vi.fn(), preparing: false, downloadModal: null }),
}));
vi.mock('../migration-downloads', () => ({}));
vi.mock('../data/migration-registry', () => ({ saveRecipe: vi.fn() }));
vi.mock('../data/replaced-migration', () => ({ deleteReplacedRun: vi.fn(async () => null), readRecords: vi.fn() }));
vi.mock('../MigrationReview', () => ({ MigrationReview: () => null }));
vi.mock('../MigrationResolve', () => ({ MigrationResolve: () => null }));
vi.mock('../MigrationDecisions', () => ({ MigrationDecisions: () => null, DECISION_STATES: [], UNDO_DECISION_STATES: [] }));
vi.mock('../MigrationRunErrors', () => ({ MigrationRunErrors: () => null }));
vi.mock('../MigrationFieldFixModal', () => ({ MigrationFieldFixModal: () => null }));

const REASON = 'QA could not be reached.';
const header = document.body.appendChild(document.createElement('div'));

async function showProject(
  run: Partial<LedgerRun>,
  totals: Partial<Record<RecordState, number>>,
  readOnlyReason: string | null = REASON,
  { inFlight, storedLimit = 2000 }: { inFlight?: number; storedLimit?: number } = {},
) {
  const updateRecipe = vi.fn(async (_change: (recipe: MigrationRecipe) => MigrationRecipe) => true);
  const runStage = vi.fn(async () => true);
  const reopen = vi.fn();
  const refresh = vi.fn(async () => undefined);
  const onEditSelection = vi.fn();
  const onReadAgain = vi.fn(async () => undefined);
  vi.mocked(useMigrationRun).mockReturnValue({
    loading: false,
    openError: null,
    controller: {
      readOnlyReason,
      recipe: normalizeRecipe({
        id: 'recipe',
        name: 'Test',
        options: { maxRecords: storedLimit },
        roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [] }],
      }),
      plan: { order: ['Account'], objects: { Account: { sobject: 'Account', label: 'Accounts' } }, problems: [] },
      orgs: { source: null, target: { isSandbox: null } },
      errorGroups: async () => [],
      mayHaveWritten: async () => false,
      countRepeatedCopies: async () => ({}),
      countSkippedBefore: async () => 0,
      getOwnDecisions: async () => ({ lost: { count: 0, updates: 0, rows: [] }, open: { count: 0, rows: [] } }),
    },
    run: {
      name: 'Run',
      phase: 'loaded',
      status: 'done',
      approvedReview: 7,
      review: { id: 7, state: 'outdated', settingsKey: '' },
      extract: { done: true },
      ...run,
    },
    records: { Account: totals },
    inFlight,
    updateRecipe,
    revision: 0,
    busy: null,
    error: null,
    progress: null,
    savingSettings: false,
    sourceOrg: { uniqueId: 'source', label: 'Source' },
    targetOrg: { uniqueId: 'target', label: 'QA' },
    runStage,
    reopen,
    refresh,
    db: {},
  } as unknown as MigrationRunHandle);
  await act(async () => {
    render(
      <MemoryRouter>
        <MigrationProject
          runId="run"
          headerActions={header}
          headerStatus={null}
          canWrite
          canDelete
          maxRecords={2000}
          upgradeMaxRecords={null}
          onClose={vi.fn()}
          onEditSelection={onEditSelection}
          onReadAgain={onReadAgain}
          onOpenMigration={vi.fn()}
        />
      </MemoryRouter>,
    );
  });
  return { runStage, updateRecipe, reopen, refresh, onEditSelection, onReadAgain };
}
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });

afterEach(cleanup);

describe('MigrationProject that is read-only', () => {
  it('shows the results and the reason, with everything that writes disabled', async () => {
    const { reopen } = await showProject({}, { created: 3, failed: 2 });
    expect(screen.getByTestId('migration-read-only').textContent).toContain(REASON);
    expect(screen.getByTestId('migration-run-table').textContent).toContain('3');
    [/^Retry 2 records/, 'Undo', 'Verify', 'Change settings'].forEach((name) => {
      expect(button(name).disabled).toBe(true);
      expect(button(name).title).toBe(REASON);
    });
    expect(button('Download results').disabled).toBe(false);
    fireEvent.click(button('Try again'));
    expect(reopen).toHaveBeenCalledTimes(1);
  });

  it('cannot continue a migration or an undo', async () => {
    await showProject({ phase: 'loading', status: 'paused' }, { created: 1, pending: 2 });
    expect(button('Continue').disabled).toBe(true);
    cleanup();
    await showProject({ phase: 'undoing', status: 'paused' }, { created: 1 });
    expect(button('Continue undo').disabled).toBe(true);
  });

  it('does not start or continue reading', async () => {
    const { runStage } = await showProject({ phase: 'new', status: 'idle', extract: { done: false } as LedgerRun['extract'] }, {});
    expect(runStage).not.toHaveBeenCalled();
    expect(button('Continue reading').disabled).toBe(true);
  });

  it('is not shown for a migration that can be written', async () => {
    await showProject({}, { created: 3, failed: 2 }, null);
    expect(screen.queryByTestId('migration-read-only')).toBeNull();
    expect(button(/^Retry 2 records/).disabled).toBe(false);
    expect(button('Undo').disabled).toBe(false);
  });
});

describe('MigrationProject after its selection was edited', () => {
  const extract = { done: true, readAt: Date.UTC(2026, 0, 2), reused: { Account: 1200, Contact: 34 } } as unknown as LedgerRun['extract'];
  const edited: Partial<LedgerRun> = { phase: 'resolved', status: 'idle', extract, carriedOver: { kept: 3, lostCount: 0, lost: [] } };
  const notice = () => screen.queryByTestId('migration-carried-over');

  beforeEach(() => vi.clearAllMocks());

  it('says what was reused and kept, and can read everything again', async () => {
    const { onReadAgain } = await showProject(edited, { pending: 1234 }, null);
    expect(notice()?.textContent).toContain('1,234 records read on');
    expect(notice()?.textContent).toContain('3 matches and decisions you made were kept.');
    await act(async () => fireEvent.click(button('Read everything again')));
    expect(onReadAgain).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Test' }),
      expect.objectContaining({ uniqueId: 'source' }),
      expect.objectContaining({ uniqueId: 'target' }),
    );
  });

  it('lists the choices that no longer apply', async () => {
    const lost: LostChoice[] = [
      { kind: 'lookup', sobject: 'Account', name: 'Acme', targetId: '001x', targetLabel: 'Acme QA', reason: 'notSelected' },
      { kind: 'decision', sobject: 'Account', name: 'Beta', decision: 'create', reason: 'matchSettingsChanged' },
      { kind: 'fixed', sobject: 'User', name: '', targetId: '005x', reason: 'targetOrgChanged' },
      { kind: 'fixed', sobject: 'Account', name: 'ParentId', targetId: '001y', reason: 'targetOrgChanged' },
      ...['One', 'Two'].map((name): LostChoice => ({ kind: 'decision', sobject: 'Account', name, decision: 'skip', reason: 'targetGone' })),
    ];
    await showProject({ ...edited, carriedOver: { kept: 0, lostCount: 8, lost } }, { pending: 1234 }, null);
    const getItems = () => Array.from(notice()?.querySelectorAll('li') ?? []).map(({ textContent }) => textContent);
    expect(getItems()).toEqual([
      'Accounts Acme: matched to Acme QA (001x) – no longer in the selection',
      'Accounts Beta: insert as a new record – match settings changed',
      'User: 005x used for lookups without a match – the target org changed',
      'Accounts: fixed value 001y for ParentId – the target org changed',
      'Accounts One: skip – the target record no longer exists',
    ]);
    fireEvent.click(button('Show all 8'));
    expect(getItems()).toHaveLength(7);
    expect(getItems()[6]).toBe('2 more');
  });

  it('says that nothing is known when the previous version is gone', async () => {
    const carriedOver = { isPreviousMissing: true, kept: 0, lostCount: 0, lost: [] };
    await showProject({ ...edited, extract: { done: true } as LedgerRun['extract'], carriedOver }, { pending: 1 }, null);
    expect(notice()?.textContent).toContain('could not be kept');
  });

  it('says which lookups may point at records that were created since', async () => {
    await showProject(
      { ...edited, carriedOver: { kept: 0, lostCount: 0, lost: [], unknownReferences: { Account: 2 } } },
      { pending: 1 },
      null,
    );
    expect(notice()?.textContent).toContain('Accounts (2)');
    expect(notice()?.textContent).toContain('lookups to them can stay empty');
  });

  it('can read everything again when the previous version is damaged', async () => {
    const damaged: Partial<LedgerRun> = { phase: 'extracting', status: 'failed', message: 'Damaged', messageCode: 'PREVIOUS_DAMAGED' };
    const { onReadAgain } = await showProject({ ...damaged, extract: { done: false } as LedgerRun['extract'] }, {}, null);
    expect(screen.queryByRole('button', { name: 'Continue reading' })).toBeNull();
    await act(async () => fireEvent.click(button('Read everything again')));
    expect(onReadAgain).toHaveBeenCalled();
  });

  it('is not shown for a migration that was not edited, or has started writing', async () => {
    await showProject({ ...edited, carriedOver: undefined }, { pending: 1 }, null);
    expect(notice()).toBeNull();
    cleanup();
    await showProject({ ...edited, phase: 'loading' }, { pending: 1 }, null);
    expect(notice()).toBeNull();
  });

  it('deletes the previous version once everything was taken over from it, and not before', async () => {
    const replaces = { runId: 'old' };
    await showProject(
      { ...edited, replaces, carriedOver: undefined, phase: 'extracting', extract: { done: false } as LedgerRun['extract'] },
      {},
      null,
    );
    expect(deleteReplacedRun).not.toHaveBeenCalled();
    cleanup();
    const { refresh } = await showProject({ ...edited, replaces }, { pending: 1 }, null);
    expect(deleteReplacedRun).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalled();
  });

  it('opens step 1 without a question, because choices are kept', async () => {
    const { onEditSelection } = await showProject(edited, { pending: 1 }, null);
    fireEvent.click(button('Edit selection'));
    expect(onEditSelection).toHaveBeenCalledWith(expect.objectContaining({ replacesRunId: 'run' }));
  });

  it('reads with what the previous version has', async () => {
    const { runStage } = await showProject({ phase: 'new', status: 'idle', extract: { done: false } as LedgerRun['extract'] }, {}, null);
    const [, stage] = runStage.mock.calls[0] as unknown as [string, (controller: object) => Promise<void>];
    const controller = {};
    await stage(controller);
    expect(readRecords).toHaveBeenCalledWith(controller);
  });
});

describe('MigrationProject menu', () => {
  beforeEach(() => vi.clearAllMocks());

  const getQuestion = () => vi.mocked(ConfirmationModalPromise).mock.calls[0]?.[0]?.content;
  const choose = async (name: string) => {
    fireEvent.click(button('More'));
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name })));
  };

  it.each([
    ['sent records without a result', { pending: 5 }, 5, '5 records'],
    ['records whose outcome is unknown', { unknown: 3 }, undefined, '3 records'],
  ])('warns before duplicating a migration with only %s', async (_name, totals, inFlight, expected) => {
    const { onEditSelection } = await showProject({ phase: 'loading', status: 'paused' }, totals, null, { inFlight });
    await choose('Duplicate migration');
    expect(getQuestion()).toContain(`${expected} may be in the target org`);
    expect(onEditSelection).not.toHaveBeenCalled();
  });

  it('warns while an undo is not finished', async () => {
    const { onEditSelection } = await showProject({ phase: 'undoing', status: 'paused' }, { created: 2, undone: 3 }, null);
    await choose('Duplicate migration');
    expect(getQuestion()).toContain('2 records written by this migration');
    expect(onEditSelection).not.toHaveBeenCalled();
  });

  it.each(['loaded', 'undone'] as const)('warns about skipped records that may exist (%s)', async (phase) => {
    const { onEditSelection } = await showProject({ phase, skippedOutcomes: 1 }, { skipped: 1 }, null);
    await choose('Duplicate migration');
    expect(getQuestion()).toContain('1 record may be in the target org, because its result is not known.');
    expect(String(getQuestion()).includes('undo this migration first')).toBe(phase === 'loaded');
    expect(onEditSelection).not.toHaveBeenCalled();
  });

  it('warns about a record that could not be undone', async () => {
    await showProject({ phase: 'undoing', status: 'idle' }, { undone: 3, undoFailed: 1 }, null);
    await choose('Duplicate migration');
    expect(getQuestion()).toContain('1 record written by this migration stays in the target org.');
  });

  it('duplicates an undone migration without a question', async () => {
    const { onEditSelection } = await showProject({ phase: 'undone' }, { undone: 3 }, null);
    await choose('Duplicate migration');
    expect(onEditSelection).toHaveBeenCalled();
  });

  it('duplicates a migration that wrote nothing without a question', async () => {
    const { onEditSelection } = await showProject({}, { failed: 3 }, null);
    await choose('Duplicate migration');
    expect(onEditSelection).toHaveBeenCalled();
  });

  it('says that a package loads into a sandbox', async () => {
    await showProject({}, { created: 1 }, null);
    fireEvent.click(button('More'));
    expect(document.body.innerHTML).toContain('load into another sandbox');
    expect(document.body.innerHTML).not.toContain('any org');
  });
});

describe('MigrationProject record limit', () => {
  const reading: Partial<LedgerRun> = { phase: 'extracting', status: 'paused', extract: { done: false } as LedgerRun['extract'] };

  it.each([100_000, 500])('continues reading with the limit of the plan instead of the stored %i', async (storedLimit) => {
    const { runStage, updateRecipe } = await showProject(reading, {}, null, { storedLimit });
    await act(async () => fireEvent.click(button('Continue reading')));
    const recipe = normalizeRecipe({
      id: 'recipe',
      name: 'Test',
      roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [] }],
      options: { maxRecords: storedLimit },
    });
    expect(updateRecipe.mock.calls[0][0](recipe).options.maxRecords).toBe(2000);
    expect(updateRecipe.mock.invocationCallOrder[0]).toBeLessThan(runStage.mock.invocationCallOrder[0]);
  });

  it('does not read when the limit could not be saved, and saves nothing when it is the same', async () => {
    const other = await showProject(reading, {}, null, { storedLimit: 500 });
    other.updateRecipe.mockResolvedValue(false);
    await act(async () => fireEvent.click(button('Continue reading')));
    expect(other.runStage).not.toHaveBeenCalled();
    cleanup();
    const same = await showProject(reading, {}, null);
    await act(async () => fireEvent.click(button('Continue reading')));
    expect(same.updateRecipe).not.toHaveBeenCalled();
    expect(same.runStage).toHaveBeenCalledTimes(1);
  });

  it('can continue a read that stopped at a lower limit than the plan has now', async () => {
    const stopped: Partial<LedgerRun> = { ...reading, status: 'failed', message: 'Limited', messageCode: 'RECORD_LIMIT' };
    await showProject(stopped, {}, null, { storedLimit: 500 });
    expect(button('Continue reading').disabled).toBe(false);
    cleanup();
    await showProject(stopped, {}, null);
    expect(screen.queryByRole('button', { name: 'Continue reading' })).toBeNull();
  });
});
