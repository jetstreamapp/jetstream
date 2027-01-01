import type {
  ErrorGroup,
  LedgerRecord,
  LedgerRun,
  LoadPreview,
  MigrationRecipe,
  PreflightIssue,
  RecordState,
  ReviewDrift,
  UndoPlan,
} from '@jetstream/data-migration-engine';
import { normalizeRecipe } from '@jetstream/data-migration-engine';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useCallback, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findBlockingMigration } from '../data/migration-registry';
import { MigrationReview } from '../MigrationReview';
import { toDriftRows } from '../MigrationReviewDrift';
import { MigrationRun } from '../MigrationRun';
import type { MigrationRunHandle } from '../useMigrationRun';

const { selectOrg, selectGroup, navigate } = vi.hoisted(() => {
  // The `@jetstream/ui` barrel reads `ResizeObserver` while it is being evaluated
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  return { selectOrg: vi.fn(), selectGroup: vi.fn(), navigate: vi.fn() };
});

vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return {
    selectedOrgIdState: atom(null, (_get, _set, value: string) => selectOrg(value)),
    ActiveOrgGroupState: atom(null, (_get, _set, value: string | null) => selectGroup(value)),
    useCanAccessTool: () => true,
  };
});
vi.mock('@jetstream/ui-core', () => ({ ConfirmPageChange: () => null, OrgLabelBadge: () => null }));
vi.mock('react-router', async (importOriginal) => ({ ...(await importOriginal<object>()), useNavigate: () => navigate }));
vi.mock('../data/jetstream-org-client', () => ({
  JetstreamOrgClient: class {
    limits = async () => ({});
  },
}));
vi.mock('../data/migration-registry', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  findBlockingMigration: vi.fn(async () => null),
}));
vi.mock('../MigrationGrid', () => ({
  toGridValue: String,
  MigrationGrid: ({
    rows,
    onSelectedKeysChange,
  }: {
    rows: { _key: string; name: string; status?: string }[];
    onSelectedKeysChange?: (keys: Set<string>) => void;
  }) => (
    <div>
      {rows.map(({ _key, name, status }) => (
        <button key={_key} title={status} onClick={() => onSelectedKeysChange?.(new Set([_key]))}>
          {`row ${name}`}
        </button>
      ))}
      {onSelectedKeysChange && <button onClick={() => onSelectedKeysChange(new Set(rows.map(({ _key }) => _key)))}>select all rows</button>}
    </div>
  ),
}));
vi.mock('../useMigrationDownload', () => ({
  useMigrationDownload: () => ({ openDownload: vi.fn(), preparing: false, downloadModal: null }),
}));
vi.mock('../migration-downloads', () => ({}));
vi.mock('../MigrationVerifyResult', () => ({ MigrationVerifyResult: () => <p>Verify result</p> }));
vi.mock('../MigrationFieldFixModal', () => ({ MigrationFieldFixModal: () => null }));

const BASE_RECIPE = normalizeRecipe({
  id: 'recipe',
  name: 'Recipe',
  roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [] }],
});
const PLAN = { order: ['Account'], objects: { Account: { sobject: 'Account', label: 'Accounts' } }, problems: [] };
/** Approved, and not compared with the target again since */
const APPROVED = { approvedReview: 7, review: { id: 7, state: 'outdated', settingsKey: '' } } as const;
const TARGET = { uniqueId: 'target', label: 'QA', orgIsSandbox: true, jetstreamOrganizationId: 'group' };

function buildPreview(counts: Partial<LoadPreview>): LoadPreview {
  return {
    sobject: 'Account',
    reviewId: 7,
    insert: 0,
    update: 0,
    unchanged: 0,
    link: 0,
    skip: 0,
    blocked: 0,
    needsDecision: 0,
    done: 0,
    ownersReplaced: 0,
    lookupsEmpty: 0,
    samples: { insert: [], update: [], unchanged: [], link: [], skip: [], blocked: [], needsDecision: [] },
    ...counts,
  };
}

const UNDO_PLAN = {
  deletes: 3,
  restores: 0,
  editedSince: 0,
  restoresEditedSince: 0,
  writtenLater: { count: 0, migrations: [] },
  heldBack: 0,
  heldBackWithOverwrite: 0,
  alreadyUndone: 0,
  notFound: 0,
  unknown: 0,
  skippedOutcomes: { count: 0, updates: 0, secondRecords: 0, examples: [] },
  hiddenUpdates: 0,
  hiddenLater: { count: 0, migrations: [] },
  mayHideOthers: false,
  neededByLater: [],
  apiRequests: 1,
  confirmedInserts: new Set(),
  records: new Map(),
  others: { records: [], objects: [], unchecked: [] },
} as unknown as UndoPlan;

interface Setup {
  counts?: Partial<LoadPreview>;
  issues?: PreflightIssue[];
  run?: Partial<LedgerRun>;
  totals?: Partial<Record<RecordState, number>>;
  unsettled?: object[];
  groups?: ErrorGroup[];
  isSandbox?: boolean | null;
  readOnlyReason?: string;
  inFlight?: number;
  hiddenSameId?: Record<string, number>;
  /** What the engine finds that the counts do not show */
  mayHaveWritten?: boolean;
  canStillWrite?: boolean;
  getShownRecords?: (rows: LedgerRecord[]) => Promise<LedgerRecord[]>;
  /** Records skipped after a lost response, and records decided about that are not written */
  lost?: object[];
  open?: object[];
}

function createControls({
  counts = {},
  issues = [],
  groups = [],
  mayHaveWritten = false,
  canStillWrite = true,
  hiddenSameId = {},
  getShownRecords = async (rows) => rows,
  lost = [],
  open = [],
}: Setup) {
  return {
    /** What the stage was said to write */
    started: vi.fn(),
    preview: vi.fn(async () => [buildPreview(counts)]),
    preflight: vi.fn(async (_preview?: LoadPreview[]) => issues),
    estimateApiCalls: () => 0,
    errorGroups: vi.fn(async () => groups),
    mayHaveWritten: vi.fn(async () => mayHaveWritten),
    canStillWrite: vi.fn(async () => canStillWrite),
    previewUndo: vi.fn(async () => UNDO_PLAN),
    verify: vi.fn(async () => ({})),
    load: vi.fn(async () => undefined),
    retry: vi.fn(async () => undefined),
    undo: vi.fn(async () => undefined),
    decide: vi.fn(async () => undefined),
    acceptSuggestedTargets: vi.fn(async (sourceIds: string[]) => sourceIds.length),
    linkRecords: vi.fn(async () => undefined),
    getShownRecords: vi.fn(getShownRecords),
    countHiddenSameId: vi.fn(async () => hiddenSameId),
    countSkippedBefore: vi.fn(async () => 0),
    getOwnDecisions: vi.fn(async () => ({
      lost: { count: lost.length, updates: 0, rows: lost },
      open: { count: open.length, rows: open },
    })),
    chooseAgain: vi.fn(async (sourceIds: string[]) => sourceIds.length),
    insertAllHiddenSameId: vi.fn(async (sobject: string) => hiddenSameId[sobject]),
    compareCandidates: vi.fn(async () => ({ sourceName: 'Acme', fields: [], missingIds: [], names: {} })),
  };
}

/** Stands in for `useMigrationRun`: a changed setting gives a new controller, as it does in the app */
function useFakeMigration(
  { run, totals = {}, unsettled = [], isSandbox = true, readOnlyReason, inFlight }: Setup,
  controls: ReturnType<typeof createControls>,
) {
  const [recipe, setRecipe] = useState<MigrationRecipe>(BASE_RECIPE);
  const [busy, setBusy] = useState<string | null>(null);
  const [db] = useState(() => ({ getRun: async () => ({}), getRecordPage: async () => unsettled, iterateRecords: async () => undefined }));
  const runStage = useCallback(
    async (label: string, stage: (controller: unknown) => Promise<unknown>, options?: { writes?: string }) => {
      controls.started(options?.writes);
      setBusy(label);
      await stage({ ...controls, recipe, plan: PLAN });
      setBusy(null);
      return true;
    },
    [controls, recipe],
  );
  return {
    controller: { ...controls, recipe, plan: PLAN, readOnlyReason, orgs: { source: null, target: { isSandbox } } },
    run: { id: 'run', name: 'Run', phase: 'resolved', status: 'idle', ...run },
    records: { Account: totals },
    inFlight,
    revision: 0,
    db,
    busy,
    savingSettings: false,
    progress: null,
    error: null,
    sourceOrg: null,
    targetOrg: TARGET,
    runStage,
    pause: vi.fn(),
    updateRecipe: async (change: (current: MigrationRecipe) => MigrationRecipe) => {
      setRecipe(change);
      return true;
    },
  } as unknown as MigrationRunHandle;
}

let header: HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  header = document.createElement('div');
  document.body.appendChild(header);
});
afterEach(() => {
  cleanup();
  header.remove();
});

async function show(element: ReactNode) {
  await act(async () => render(element));
}
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const queryButton = (name: string | RegExp) => screen.queryByRole('button', { name });
const click = (element: HTMLElement) => act(async () => fireEvent.click(element));

describe('MigrationReview', () => {
  async function showReview(setup: Setup) {
    const controls = createControls(setup);
    const props = { onBack: vi.fn(), onOpenSettings: vi.fn(), onStart: vi.fn(), onOpenMigration: vi.fn() };
    const Host = () => (
      <MigrationReview
        migration={useFakeMigration(setup, controls)}
        apiVersion="68.0"
        headerActions={header}
        canWrite
        isContinuing={false}
        {...props}
      />
    );
    await show(<Host />);
    return { controls, ...props };
  }

  it('compares again only for an option that changes the outcome', async () => {
    const { controls } = await showReview({ counts: { insert: 3 } });
    expect(controls.preview).toHaveBeenCalledTimes(1);
    expect(controls.preflight.mock.calls[0][0]).toHaveLength(1);

    await click(screen.getByLabelText(/Pause after the first batch/));
    expect(screen.getByLabelText<HTMLInputElement>(/Pause after the first batch/).checked).toBe(true);
    expect(controls.preview).toHaveBeenCalledTimes(1);
    expect(button('Start migration').disabled).toBe(false);

    await click(button('Advanced options'));
    await click(screen.getByLabelText(/Write child records/));
    expect(controls.preview).toHaveBeenCalledTimes(2);
    expect(button('Advanced options (1 changed)')).toBeTruthy();
    expect(queryButton(/assignment rules/)).toBeNull();
  });

  it('pauses after the first batch by default above 200 records, until that is turned off', async () => {
    const getPause = () => screen.getByLabelText<HTMLInputElement>(/Pause after the first batch/);
    await showReview({ counts: { insert: 150, update: 50 } });
    expect(getPause().checked).toBe(false);
    cleanup();
    await showReview({ counts: { insert: 151, update: 50 } });
    expect(getPause().checked).toBe(true);
    await click(getPause());
    expect(getPause().checked).toBe(false);
    await click(button('Start migration'));
    expect(screen.getByTestId('migration-confirm-modal').textContent).not.toContain('pauses after the first batch');
  });

  it.each([
    [{ insert: 1 }, 'This inserts 1 record in'],
    [{ insert: 3 }, 'This inserts 3 records in'],
    [{ update: 2 }, 'This updates 2 records in'],
    [{ insert: 3, update: 2 }, 'This inserts 3 and updates 2 records in'],
  ])('says only what will be written: %j', async (counts, expected) => {
    await showReview({ counts });
    await click(button('Start migration'));
    expect(screen.getByTestId('migration-confirm-modal').textContent).toContain(expected);
  });

  it('moves focus to the heading when the screen opens, unless something has it', async () => {
    await showReview({ counts: { insert: 3 } });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Changes to QA' })));
    cleanup();
    const input = document.createElement('input');
    header.appendChild(input);
    input.focus();
    await showReview({ counts: { insert: 3 } });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(document.activeElement).toBe(input);
  });

  it('goes by what the target org said it is, not by the stored org', async () => {
    await showReview({ counts: { insert: 3 }, isSandbox: false });
    expect(screen.getByTestId('migration-review').textContent).toContain('The target is a production org.');
    await click(button('Start migration'));
    expect(button('Write to QA').disabled).toBe(true);
    expect(screen.getByPlaceholderText('QA')).toBeTruthy();
  });

  it('compares nothing and cannot start while the migration is read-only', async () => {
    const { controls } = await showReview({ counts: { insert: 3 }, isSandbox: null, readOnlyReason: 'Not reachable' });
    expect(controls.preview).not.toHaveBeenCalled();
    expect(button('Start migration').disabled).toBe(true);
    expect(button('Refresh').disabled).toBe(true);
    expect(screen.queryByText(/did not finish/)).toBeNull();
  });

  it('approves the review that was shown', async () => {
    const { onStart } = await showReview({ counts: { insert: 3, update: 2 } });
    await click(button('Start migration'));
    await click(button('Write to QA'));
    expect(onStart).toHaveBeenCalledWith({ approvedReview: 7, requireReview: true });
  });

  it('does not start next to another migration that is not over, names it, and opens it', async () => {
    vi.mocked(findBlockingMigration).mockResolvedValueOnce({ id: 'other', name: 'First copy', reason: 'stopped' });
    const { onOpenMigration } = await showReview({ counts: { insert: 3 } });
    expect(button('Start migration').disabled).toBe(true);
    expect(button('Start migration').title).toContain('First copy');
    expect(screen.getByTestId('migration-blocked').textContent).toContain('First copy');
    await click(button('Open First copy'));
    expect(onOpenMigration).toHaveBeenCalledWith('other');
    await click(button('Refresh'));
    expect(screen.queryByTestId('migration-blocked')).toBeNull();
    expect(button('Start migration').disabled).toBe(false);
  });

  it('looks again by itself while another migration is in the way, and stops when the screen is left', async () => {
    vi.useFakeTimers();
    try {
      const other = { id: 'other', name: 'First copy', reason: 'running' } as const;
      vi.mocked(findBlockingMigration)
        .mockResolvedValueOnce(other)
        .mockResolvedValueOnce({ ...other });
      await showReview({ counts: { insert: 3 } });
      expect(button('Start migration').disabled).toBe(true);
      const wait = () => act(async () => vi.advanceTimersByTimeAsync(5000));
      await wait();
      expect(screen.getByTestId('migration-blocked')).toBeTruthy();
      await wait();
      expect(screen.queryByTestId('migration-blocked')).toBeNull();
      expect(button('Start migration').disabled).toBe(false);
      await wait();
      expect(findBlockingMigration).toHaveBeenCalledTimes(3);
      cleanup();

      vi.mocked(findBlockingMigration).mockResolvedValueOnce(other);
      await showReview({ counts: { insert: 3 } });
      cleanup();
      await wait();
      expect(findBlockingMigration).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not start with an incomplete lookup setting and opens that setting', async () => {
    const issue: PreflightIssue = { kind: 'policyIncomplete', sobject: 'User', field: '', label: 'User', message: 'Select the user.' };
    const { onOpenSettings } = await showReview({ counts: { insert: 3 }, issues: [issue] });
    expect(button('Start migration').disabled).toBe(true);
    expect(button('Start migration').title).toContain('User');
    await click(button('Open settings for User'));
    expect(onOpenSettings).toHaveBeenCalledWith('User');
  });

  it('says when there is nothing to write', async () => {
    await showReview({ counts: { skip: 4 } });
    expect(screen.getByText(/No records will be inserted or updated/)).toBeTruthy();
    expect(button('Start migration').disabled).toBe(true);
  });

  it('leads to the decisions when those are what keeps records from being written', async () => {
    await showReview({ counts: { needsDecision: 2, skip: 1 } });
    const text = screen.getByTestId('migration-review').textContent;
    expect(text).toContain('No records will be inserted or updated until you choose what to do with the 2 records under Needs decision.');
    expect(text).not.toContain('Change the settings to write records');
  });

  it('can set lookups that were rejected when there is nothing else to write', async () => {
    const setup: Setup = { counts: { done: 6, lookupUpdates: 2 }, run: { phase: 'loaded', status: 'done' }, isSandbox: false };
    const { onStart } = await showReview(setup);
    expect(screen.getByTestId('migration-review').textContent).toContain('Lookups will be set on 2 records that were already written.');
    expect(screen.queryByText(/No records will be inserted or updated/)).toBeNull();
    expect(button('Start migration').disabled).toBe(false);
    await click(button('Start migration'));
    expect(screen.getByTestId('migration-confirm-modal').textContent).toContain('This sets lookups on 2 records');
    expect(button('Write to QA').disabled).toBe(true);
    await act(async () => fireEvent.change(screen.getByPlaceholderText('QA'), { target: { value: 'QA' } }));
    await click(button('Write to QA'));
    expect(onStart).toHaveBeenCalledWith({ approvedReview: 7, requireReview: true });
  });

  it('opens Automation Control for the target org', async () => {
    await showReview({ counts: { insert: 1 } });
    await click(button('Open Automation Control for QA'));
    expect(selectOrg).toHaveBeenCalledWith('target');
    expect(selectGroup).toHaveBeenCalledWith('group');
    expect(navigate).toHaveBeenCalledTimes(1);
  });
});

describe('decisions on the review', () => {
  const DECIDED = { sourceId: 's1', sobject: 'Account', name: 'Acme', state: 'pending', decision: { kind: 'target', targetId: '001x' } };

  async function showDecided(canWrite: boolean) {
    const setup: Setup = { counts: { update: 1 }, open: [DECIDED] };
    const controls = createControls(setup);
    const props = { onBack: vi.fn(), onOpenSettings: vi.fn(), onStart: vi.fn(), onOpenMigration: vi.fn() };
    const Host = () => (
      <MigrationReview
        migration={useFakeMigration(setup, controls)}
        apiVersion="68.0"
        headerActions={header}
        canWrite={canWrite}
        writeDeniedReason="No access"
        isContinuing={false}
        {...props}
      />
    );
    await show(<Host />);
    return controls;
  }

  it('are listed, can be taken back, and compare again', async () => {
    const controls = await showDecided(true);
    expect(screen.getByTestId('migration-decided').textContent).toContain('1 record you decided about');
    expect(screen.getByTestId('migration-decided').textContent).toContain('Nothing was written for it yet');
    expect(screen.queryByText(/earlier migration/)).toBeNull();
    expect(button('Choose again').disabled).toBe(true);
    await click(button('row Acme'));
    await click(button('Choose again'));
    await waitFor(() => expect(controls.chooseAgain).toHaveBeenCalledWith(['s1']));
    await waitFor(() => expect(controls.preview).toHaveBeenCalledTimes(2));
  });

  it('cannot be taken back without access to write', async () => {
    await showDecided(false);
    await click(button('row Acme'));
    expect(button('Choose again').disabled).toBe(true);
    expect(button('Choose again').title).toBe('No access');
  });
});

describe('MigrationRun', () => {
  async function showRun(setup: Setup) {
    const controls = createControls(setup);
    const props = { onChangeSettings: vi.fn(), onReview: vi.fn() };
    const Host = () => <MigrationRun migration={useFakeMigration(setup, controls)} headerActions={header} canWrite canDelete {...props} />;
    await show(<Host />);
    return { controls, ...props };
  }
  const brandButtons = () => Array.from(document.querySelectorAll('.slds-button_brand')).map(({ textContent }) => textContent);

  it('says which records were sent without a result yet, and offers to undo them', async () => {
    await showRun({ run: { ...APPROVED, phase: 'loading', status: 'paused' }, totals: { pending: 5 }, inFlight: 5 });
    expect(screen.getByText('0 of 5 records processed, 5 sent and waiting for a result')).toBeTruthy();
    expect(button('Undo').disabled).toBe(false);
    cleanup();
    await showRun({ run: { ...APPROVED, phase: 'loading', status: 'paused' }, totals: { pending: 5 } });
    expect(screen.getByText('0 of 5 records processed')).toBeTruthy();
    expect(queryButton('Undo')).toBeNull();
  });

  it.each(['failed', 'running'] as const)('does not offer to undo a migration that never wrote (%s)', async (status) => {
    const setup: Setup = { run: { ...APPROVED, phase: 'loading', status }, totals: { pending: 6 } };
    await showRun(setup);
    expect(queryButton('Undo')).toBeNull();
    cleanup();
    await showRun({ ...setup, mayHaveWritten: true });
    expect(button('Undo').disabled).toBe(false);
  });

  it('leads to the decisions when a retry cannot write what is held back', async () => {
    const group = { key: 'key', sobject: 'Account', code: 'BLOCKED', message: '', fields: [], samples: [], isLookupUpdate: false };
    const { controls } = await showRun({
      run: { ...APPROVED, phase: 'loaded', status: 'done' },
      totals: { unknown: 1, blocked: 3 },
      groups: [{ ...group, count: 3, isBlocked: true, waitingCount: 3 }],
    });
    expect(brandButtons()).toEqual(['Decide 1 record']);
    const section = document.getElementById('migration-run-decisions') as HTMLElement;
    section.scrollIntoView = vi.fn();
    await click(button('Decide 1 record'));
    expect(document.activeElement).toBe(section);
    expect(controls.retry).not.toHaveBeenCalled();
  });

  it('has one main action while records are waiting, and says that a retry continues too', async () => {
    const { controls } = await showRun({
      run: { ...APPROVED, phase: 'loading', status: 'paused', message: 'Paused by you' },
      totals: { pending: 800, failed: 2 },
    });
    expect(brandButtons()).toEqual(['Continue']);
    await click(button('Retry 2 and continue'));
    expect(controls.retry).toHaveBeenCalledTimes(1);
    await click(button('Continue'));
    expect(controls.load).toHaveBeenCalledWith({ requireReview: true });
    // Both are held back while another migration writes
    expect(controls.started.mock.calls).toEqual([['load'], ['load']]);
  });

  it('does not ask for a review of a finished migration when nothing is left to write', async () => {
    const setup: Setup = { run: { ...APPROVED, phase: 'loaded', status: 'done', needsReview: true }, totals: { created: 3 } };
    await showRun({ ...setup, canStillWrite: false });
    expect(screen.getByText('Finished. 3 records processed.')).toBeTruthy();
    expect(screen.queryByText(/Review the changes/)).toBeNull();
    expect(brandButtons()).toEqual([]);
    cleanup();
    await showRun({ ...setup, canStillWrite: true });
    expect(brandButtons()).toEqual(['Review changes']);
  });

  it('hides the result of a check while it looks at what can be undone', async () => {
    const { controls } = await showRun({ run: { ...APPROVED, phase: 'loaded', status: 'done' }, totals: { created: 3 } });
    await click(button('Verify'));
    expect(screen.getByText('Verify result')).toBeTruthy();
    let finish: (plan: UndoPlan) => void = () => undefined;
    controls.previewUndo.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await click(button('Undo'));
    expect(screen.queryByText('Verify result')).toBeNull();
    await act(async () => finish(UNDO_PLAN));
    await click(button('Cancel'));
    // Nothing was undone, so it still holds
    expect(screen.getByText('Verify result')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(button('Undo')));
  });

  it('moves focus to the heading when the button that had it is gone', async () => {
    await showRun({ run: { ...APPROVED, phase: 'loaded', status: 'done' }, totals: { created: 3 } });
    const heading = screen.getByRole('heading', { name: 'Results' });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    button('Undo').focus();
    await click(button('Undo'));
    await click(button('Undo the migration'));
    await waitFor(() => expect(document.activeElement).toBe(heading));
  });

  it('sends changes back to the review', async () => {
    const { controls, onReview } = await showRun({
      run: { ...APPROVED, phase: 'loading', status: 'paused', needsReview: true },
      totals: { pending: 8, failed: 2 },
    });
    expect(brandButtons()).toEqual(['Review changes']);
    expect(queryButton(/Retry|Continue/)).toBeNull();
    await click(button('Review changes'));
    expect(onReview).toHaveBeenCalledTimes(1);
    expect(controls.load).not.toHaveBeenCalled();
  });

  it.each([
    ['the target was compared again since the approval', { ...APPROVED, review: { ...APPROVED.review, id: 8 } }],
    ['an earlier version approved a number of updates', { approvedUpdates: { Account: 2 } }],
    ['nothing was approved', {}],
  ])('offers only the review when %s', async (_, run) => {
    await showRun({ run: { phase: 'loading', status: 'paused', ...run }, totals: { pending: 8, failed: 2 } });
    expect(brandButtons()).toEqual(['Review changes']);
    expect(queryButton(/Retry|Continue/)).toBeNull();
  });

  it('shows what is no longer as reviewed', async () => {
    const reviewDrift: ReviewDrift = {
      sobject: 'Account',
      count: 60,
      records: [
        {
          sourceId: 's1',
          name: 'Acme',
          reviewed: { action: 'update', targetId: 'a' },
          now: { action: 'update', targetId: 'b', changes: [{ field: 'Industry', from: 'Old', to: 'Energy' }] },
        },
      ],
    };
    await showRun({ run: { ...APPROVED, phase: 'loading', status: 'paused', needsReview: true, reviewDrift }, totals: { pending: 60 } });
    expect(screen.getByTestId('migration-review-drift').textContent).toContain('60 Accounts records are no longer as you approved');
    expect(screen.getByText('The first 1 are shown.')).toBeTruthy();
    expect(button('row Acme')).toBeTruthy();
    expect(toDriftRows(reviewDrift.records)).toMatchObject([
      { reviewedAction: 'Update', reviewedTargetId: 'a', nowTargetId: 'b', field: 'Industry', from: 'Old', to: 'Energy' },
    ]);
    expect(brandButtons()).toEqual(['Review changes']);
  });

  it('says why a run stopped after it is opened again', async () => {
    await showRun({ run: { phase: 'loading', status: 'failed', message: 'Session expired' }, totals: { pending: 8 } });
    expect(screen.getByRole('heading', { name: 'Stopped' })).toBeTruthy();
    expect(screen.getByText('Session expired')).toBeTruthy();
  });

  it('does not report lookup errors as a clean finish', async () => {
    const group = {
      key: 'key',
      sobject: 'Account',
      code: 'INVALID',
      message: 'Bad lookup',
      fields: [],
      count: 1,
      samples: [],
      isLookupUpdate: true,
      isBlocked: false,
    };
    await showRun({ run: { ...APPROVED, phase: 'loaded', status: 'done', lookupFailures: 1 }, totals: { created: 8 }, groups: [group] });
    expect(screen.getByText('Finished with errors.')).toBeTruthy();
    expect(brandButtons()).toEqual(['Retry 1 lookup']);
  });

  it('matches a record to an existing one with only what the write mode allows', async () => {
    const targetId = '001000000000001AAA';
    const row = { sourceId: 's1', sobject: 'Account', name: 'Acme', state: 'unknown', action: 'insert', candidateTargetIds: [targetId] };
    const { controls } = await showRun({ run: { phase: 'loaded', status: 'done' }, totals: { unknown: 1 }, unsettled: [row] });
    await click(button('row Acme'));
    await click(button('Match to existing'));
    expect(await screen.findByText(targetId, { exact: false })).toBeTruthy();
    expect(queryButton('Update')).toBeNull();
    expect(screen.getByTestId('migration-match-modal').textContent).toContain('Undo will not delete it');
    await click(button('Link only'));
    await waitFor(() =>
      expect(controls.decide).toHaveBeenCalledWith(['s1'], { kind: 'link', targetId }, { expectedCandidates: { s1: [targetId] } }),
    );
    expect(await screen.findByText('1 record will be linked to the existing record.')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { level: 2 })));
  });

  it('inserts all records that may have a hidden record with the same Id, also the ones that are not listed', async () => {
    const row = { sourceId: 's1', sobject: 'Account', name: 'Acme', state: 'needsDecision', candidateTargetIds: [] };
    const { controls } = await showRun({
      run: { phase: 'resolved' },
      totals: { needsDecision: 1200 },
      unsettled: [row],
      hiddenSameId: { Account: 1200 },
    });
    await click(await screen.findByRole('button', { name: /^Insert all 1,200 / }));
    expect(controls.insertAllHiddenSameId).not.toHaveBeenCalled();
    expect(screen.getByTestId('migration-insert-hidden-modal').textContent).toContain('creates duplicates');
    await click(button('Insert all'));
    await waitFor(() => expect(controls.insertAllHiddenSameId).toHaveBeenCalledWith('Account'));
  });

  it.each([1, 2])('says that undo deletes a record that is confirmed after a lost response (%i)', async (count) => {
    const rows = Array.from({ length: count }, (_, i) => ({
      sourceId: `s${i}`,
      sobject: 'Account',
      name: `Acme ${i}`,
      state: 'unknown',
      action: 'insert',
      candidateTargetIds: [`00100000000000${i}AAA`],
      insertedCandidateIds: [`00100000000000${i}AAA`],
    }));
    const { controls } = await showRun({ run: { phase: 'loaded', status: 'done' }, totals: { unknown: count }, unsettled: rows });
    expect(screen.getByTestId('migration-decisions').textContent).toContain('Undo will delete');
    if (count === 1) {
      await click(button('row Acme 0'));
      await click(button('Match to existing'));
      expect(screen.getByTestId('migration-match-modal').textContent).toContain('Undo will delete it');
      expect(queryButton('Link only')).toBeNull();
      await click(button('Confirm'));
      await waitFor(() =>
        expect(controls.decide).toHaveBeenCalledWith(
          ['s0'],
          { kind: 'link', targetId: '001000000000000AAA' },
          { expectedCandidates: { s0: ['001000000000000AAA'] } },
        ),
      );
      expect(await screen.findByText('1 record confirmed as created by the migration.')).toBeTruthy();
    }
  });

  const LOST = { sobject: 'Account', state: 'unknown', action: 'insert' };

  it('says from which possible matches a record was inserted or skipped', async () => {
    const row = { ...LOST, sourceId: 's1', name: 'Acme', candidateTargetIds: ['001000000000001AAA'] };
    for (const [label, kind] of [
      ['Insert', 'create'],
      ['Skip', 'skip'],
    ]) {
      const { controls } = await showRun({ run: { phase: 'loaded', status: 'done' }, totals: { unknown: 1 }, unsettled: [row] });
      await click(button('row Acme'));
      await click(button(label));
      const expectedCandidates = { s1: ['001000000000001AAA'] };
      await waitFor(() => expect(controls.decide).toHaveBeenCalledWith(['s1'], { kind }, { expectedCandidates }));
      cleanup();
    }
  });

  it('reports how many matches were stored, not how many records were selected', async () => {
    const rows = [1, 2].map((i) => ({
      ...LOST,
      sourceId: `s${i}`,
      name: `Acme ${i}`,
      candidateTargetIds: [`00100000000000${i}AAA`],
      insertedCandidateIds: [`00100000000000${i}AAA`],
    }));
    const { controls } = await showRun({ run: { phase: 'loaded', status: 'done' }, totals: { unknown: 2 }, unsettled: rows });
    controls.acceptSuggestedTargets.mockResolvedValue(1);
    await click(button('select all rows'));
    await click(button('Match to existing'));
    await click(button('Confirm'));
    expect(await screen.findByText('1 record confirmed as created by the migration.')).toBeTruthy();
  });

  it('names what is left to settle after a lost insert, and leads to it', async () => {
    await showRun({
      run: { phase: 'loaded', status: 'done' },
      totals: { created: 1, unknown: 1 },
      unsettled: [{ ...LOST, sourceId: 's1' }],
    });
    expect(screen.getByText('Finished. For 1 record the outcome is unknown.')).toBeTruthy();
    expect(screen.queryByText(/Some records need a decision/)).toBeNull();
    expect(button('Show 1 outcome unknown')).toBeTruthy();
    cleanup();
    await showRun({ run: { phase: 'loaded', status: 'done' }, totals: { needsDecision: 2, unknown: 1 } });
    expect(screen.getByText('Finished. 2 records need a decision. For 1 record the outcome is unknown.')).toBeTruthy();
  });

  it('lists records by the names that may be shown', async () => {
    const row = { ...LOST, sourceId: 's1', name: 'Secret', candidateTargetIds: [] };
    const getShownRecords = async (records: LedgerRecord[]) => records.map((record) => ({ ...record, name: record.sourceId }));
    await showRun({ run: { phase: 'loaded', status: 'done' }, totals: { unknown: 1 }, unsettled: [row], getShownRecords });
    expect(button('row s1')).toBeTruthy();
    expect(queryButton('row Secret')).toBeNull();
  });

  it('only lets records be left as is while undoing', async () => {
    const lost = { sourceId: 's1', sobject: 'Account', name: 'Acme', state: 'unknown', action: 'insert' };
    const { controls } = await showRun({ run: { phase: 'undoing', status: 'idle' }, totals: { undone: 3, unknown: 1 }, unsettled: [lost] });
    expect(brandButtons()).toEqual([]);
    expect(queryButton('Create')).toBeNull();
    expect(queryButton('Match to existing')).toBeNull();
    await click(button('row Acme'));
    await click(button('Leave as is'));
    await waitFor(() => expect(controls.decide).toHaveBeenCalledWith(['s1'], { kind: 'skip' }, { expectedCandidates: { s1: [] } }));
  });

  it('lets a lost insert be confirmed while undoing, and nothing else', async () => {
    const [own, other] = ['001000000000001AAA', '001000000000002AAA'];
    const rows = [
      { ...LOST, sourceId: 's1', name: 'Own', candidateTargetIds: [own, other], insertedCandidateIds: [own] },
      { ...LOST, sourceId: 's2', name: 'Other', candidateTargetIds: [other], insertedCandidateIds: [] },
    ];
    const { controls } = await showRun({ run: { phase: 'undoing', status: 'idle' }, totals: { unknown: 2 }, unsettled: rows });
    expect(queryButton('Insert')).toBeNull();
    await click(button('row Other'));
    expect(button('Match to existing').disabled).toBe(true);
    await click(button('row Own'));
    await click(button('Match to existing'));
    expect(queryButton('Link only')).toBeNull();
    expect(queryButton('Update')).toBeNull();
    expect(screen.queryByLabelText(/record Id from the target org/)).toBeNull();
    await click(screen.getByRole('radio', { name: other }));
    expect(button('Confirm').disabled).toBe(true);
    await click(screen.getByRole('radio', { name: own }));
    await click(button('Confirm'));
    const expectedCandidates = { s1: [own, other] };
    await waitFor(() => expect(controls.decide).toHaveBeenCalledWith(['s1'], { kind: 'link', targetId: own }, { expectedCandidates }));
    expect(await screen.findByText('1 record confirmed as created by the migration.')).toBeTruthy();
  });

  it('links several records in one go', async () => {
    const rows = [1, 2].map((i) => ({ ...LOST, sourceId: `s${i}`, name: `Acme ${i}`, candidateTargetIds: [`00100000000000${i}AAA`] }));
    const { controls } = await showRun({ run: { phase: 'loaded', status: 'done' }, totals: { unknown: 2 }, unsettled: rows });
    await click(button('select all rows'));
    await click(button('Match to existing'));
    await click(button('Link only'));
    await waitFor(() => expect(controls.linkRecords).toHaveBeenCalledTimes(1));
    expect(controls.linkRecords).toHaveBeenCalledWith(
      rows.map(({ sourceId, candidateTargetIds: [targetId] }) => ({ sourceId, targetId })),
      { expectedCandidates: { s1: ['001000000000001AAA'], s2: ['001000000000002AAA'] } },
    );
    expect(controls.decide).not.toHaveBeenCalled();
  });

  const SKIPPED = {
    sourceId: 's1',
    sobject: 'Account',
    name: 'Acme',
    state: 'skipped',
    action: 'insert',
    targetId: null,
    decision: { kind: 'skip' },
    decisionIsOutcome: true,
    skippedOutcome: 'skipped',
    candidateTargetIds: ['001000000000001AAA'],
    insertedCandidateIds: ['001000000000001AAA'],
  };
  const isWarning = (text: string) => !!screen.getByText(text, { exact: false }).closest('.slds-theme_warning');

  it.each(['loaded', 'undone'] as const)('does not look like a success when a skipped record may exist (%s)', async (phase) => {
    const { controls } = await showRun({
      run: { phase, status: 'done' },
      totals: { skipped: 1 },
      lost: [SKIPPED],
      mayHaveWritten: true,
    });
    expect(isWarning('1 record may exist in QA: the response to its request was lost.')).toBe(true);
    expect(!!queryButton('Undo')).toBe(phase === 'loaded');
    await click(button('row Acme'));
    await click(button('Choose again'));
    await waitFor(() => expect(controls.chooseAgain).toHaveBeenCalledWith(['s1']));
    expect(await screen.findByText('You can decide about 1 record again.')).toBeTruthy();
  });

  it('goes by the stored count until the skipped records are known', async () => {
    await showRun({ run: { phase: 'loaded', status: 'done', skippedOutcomes: 2 }, totals: { skipped: 2 }, lost: [SKIPPED, SKIPPED] });
    expect(isWarning('2 records may exist in QA: the response to their request was lost.')).toBe(true);
  });

  it('only asks again during an undo when the record can be confirmed', async () => {
    const other = { ...SKIPPED, sourceId: 's2', name: 'Other', insertedCandidateIds: [] };
    await showRun({ run: { phase: 'undone', status: 'done' }, totals: { skipped: 2 }, lost: [SKIPPED, other] });
    await click(button('row Other'));
    expect(button('Choose again').disabled).toBe(true);
    await click(button('row Acme'));
    expect(button('Choose again').disabled).toBe(false);
  });

  it.each([
    ['loaded', 'created'],
    ['undone', 'undone'],
  ] as const)('says what is left to do for a record that was inserted again (%s)', async (phase, state) => {
    const again = {
      ...SKIPPED,
      state,
      targetId: '001000000000009AAA',
      decision: { kind: 'create' },
      skippedOutcome: undefined,
      lostInserts: 1,
    };
    await showRun({ run: { phase, status: 'done' }, totals: { [state]: 1 }, lost: [again], mayHaveWritten: true });
    const panel = screen.getByTestId('migration-skipped-outcomes');
    expect(panel.textContent).toContain('the first request may have created a second one. Delete that in QA yourself');
    expect(panel.textContent).not.toContain('To match one to the record it became');
    await click(button('row Acme'));
    expect(button('Choose again').disabled).toBe(true);
    expect(button('Choose again').title).toBe(
      'It was written, so it cannot be matched again. The first request may have created a second record: delete that in the target org yourself.',
    );
  });

  it('lists a record that was decided about and may exist only once, with the choice and how it went', async () => {
    const decided = { ...SKIPPED, state: 'failed', decision: { kind: 'create' }, skippedOutcome: undefined, lostInserts: 1 };
    await showRun({ run: { phase: 'loaded', status: 'done' }, totals: { failed: 1 }, lost: [decided] });
    expect(screen.queryByTestId('migration-decided')).toBeNull();
    expect(button('row Acme').title).toBe('Failed');
  });

  it('says why an undo with a skipped update to restore cannot go on yet', async () => {
    const update = { ...SKIPPED, action: 'update', targetId: '001000000000001AAA', beforeImages: ['b1'] };
    await showRun({ run: { phase: 'undoing', status: 'idle' }, totals: { unknown: 1, skipped: 1 }, lost: [update] });
    expect(queryButton('Continue undo')).toBeNull();
    expect(
      isWarning('Skipped updates are not restored yet. To continue the undo, decide about the records with an unknown outcome first.'),
    ).toBe(true);
  });

  it('continues an undo that has a skipped update to restore, and shows what it does first', async () => {
    const update = { ...SKIPPED, action: 'update', targetId: '001000000000001AAA', beforeImages: ['b1'] };
    const { controls } = await showRun({ run: { phase: 'undoing', status: 'idle' }, totals: { undone: 3, skipped: 1 }, lost: [update] });
    expect(screen.queryByText(/All records are settled/)).toBeNull();
    expect(queryButton('Finish undo')).toBeNull();
    await click(button('Continue undo'));
    expect(controls.previewUndo).toHaveBeenCalledTimes(1);
  });

  it('can finish an undo with nothing left to undo', async () => {
    const { controls } = await showRun({ run: { phase: 'undoing', status: 'idle' }, totals: { undone: 3 } });
    await click(button('Finish undo'));
    expect(controls.undo).toHaveBeenCalledTimes(1);
  });
});
