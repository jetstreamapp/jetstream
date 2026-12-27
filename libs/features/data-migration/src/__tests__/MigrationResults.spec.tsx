import type { ErrorGroup, LedgerRun, LoadPreview, MigrationRecipe, PreflightIssue, RecordState } from '@jetstream/data-migration-engine';
import { normalizeRecipe } from '@jetstream/data-migration-engine';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useCallback, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MigrationReview } from '../MigrationReview';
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
vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  query: async () => ({ queryResults: { records: [{ Id: '001000000000001AAA', Name: 'Acme in QA' }] } }),
}));
vi.mock('../data/jetstream-org-client', () => ({
  JetstreamOrgClient: class {
    limits = async () => ({});
  },
}));
vi.mock('../MigrationGrid', () => ({
  toGridValue: String,
  MigrationGrid: ({
    rows,
    onSelectedKeysChange,
  }: {
    rows: { _key: string; name: string }[];
    onSelectedKeysChange?: (keys: Set<string>) => void;
  }) => (
    <div>
      {rows.map(({ _key, name }) => (
        <button key={_key} onClick={() => onSelectedKeysChange?.(new Set([_key]))}>
          {`row ${name}`}
        </button>
      ))}
    </div>
  ),
}));
vi.mock('../useMigrationDownload', () => ({
  useMigrationDownload: () => ({ openDownload: vi.fn(), preparing: false, downloadModal: null }),
}));
vi.mock('../migration-downloads', () => ({}));
vi.mock('../MigrationFieldFixModal', () => ({ MigrationFieldFixModal: () => null }));

const BASE_RECIPE = normalizeRecipe({
  id: 'recipe',
  name: 'Recipe',
  roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [] }],
});
const PLAN = { order: ['Account'], objects: { Account: { sobject: 'Account', label: 'Accounts' } }, problems: [] };
const TARGET = { uniqueId: 'target', label: 'QA', orgIsSandbox: true, jetstreamOrganizationId: 'group' };

function buildPreview(counts: Partial<LoadPreview>): LoadPreview {
  return {
    sobject: 'Account',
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

interface Setup {
  counts?: Partial<LoadPreview>;
  issues?: PreflightIssue[];
  run?: Partial<LedgerRun>;
  totals?: Partial<Record<RecordState, number>>;
  unsettled?: object[];
  groups?: ErrorGroup[];
}

function createControls({ counts = {}, issues = [], groups = [] }: Setup) {
  return {
    preview: vi.fn(async () => [buildPreview(counts)]),
    preflight: vi.fn(async (_preview?: LoadPreview[]) => issues),
    estimateApiCalls: () => 0,
    errorGroups: vi.fn(async () => groups),
    load: vi.fn(async () => undefined),
    retry: vi.fn(async () => undefined),
    undo: vi.fn(async () => undefined),
    decide: vi.fn(async () => undefined),
  };
}

/** Stands in for `useMigrationRun`: a changed setting gives a new controller, as it does in the app */
function useFakeMigration({ run, totals = {}, unsettled = [] }: Setup, controls: ReturnType<typeof createControls>) {
  const [recipe, setRecipe] = useState<MigrationRecipe>(BASE_RECIPE);
  const [busy, setBusy] = useState<string | null>(null);
  const [db] = useState(() => ({ getRecordPage: async () => unsettled, iterateRecords: async () => undefined }));
  const runStage = useCallback(
    async (label: string, stage: (controller: unknown) => Promise<unknown>) => {
      setBusy(label);
      await stage({ ...controls, recipe, plan: PLAN });
      setBusy(null);
      return true;
    },
    [controls, recipe],
  );
  return {
    controller: { ...controls, recipe, plan: PLAN },
    run: { name: 'Run', phase: 'resolved', status: 'idle', ...run },
    records: { Account: totals },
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
    const props = { onBack: vi.fn(), onOpenSettings: vi.fn(), onStart: vi.fn() };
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

  it('passes the approved updates of what was shown', async () => {
    const { onStart } = await showReview({ counts: { insert: 3, update: 2 } });
    await click(button('Start migration'));
    await click(button('Write to QA'));
    expect(onStart).toHaveBeenCalledWith({ approvedUpdates: { Account: 2 } });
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

  it('opens Automation Control for the target org', async () => {
    await showReview({ counts: { insert: 1 } });
    await click(button('Open Automation Control for QA'));
    expect(selectOrg).toHaveBeenCalledWith('target');
    expect(selectGroup).toHaveBeenCalledWith('group');
    expect(navigate).toHaveBeenCalledTimes(1);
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

  it('has one main action while records are waiting, and says that a retry continues too', async () => {
    const { controls } = await showRun({
      run: { phase: 'loading', status: 'paused', message: 'Paused by you' },
      totals: { pending: 800, failed: 2 },
    });
    expect(brandButtons()).toEqual(['Continue']);
    await click(button('Retry 2 and continue'));
    expect(controls.retry).toHaveBeenCalledTimes(1);
  });

  it('sends changes back to the review', async () => {
    const { controls, onReview } = await showRun({
      run: { phase: 'loading', status: 'paused', needsReview: true },
      totals: { pending: 8, failed: 2 },
    });
    expect(brandButtons()).toEqual(['Review changes']);
    expect(queryButton(/Retry|Continue/)).toBeNull();
    await click(button('Review changes'));
    expect(onReview).toHaveBeenCalledTimes(1);
    expect(controls.load).not.toHaveBeenCalled();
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
    await showRun({ run: { phase: 'loaded', status: 'done', lookupFailures: 1 }, totals: { created: 8 }, groups: [group] });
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
    await click(button('Link only'));
    await waitFor(() => expect(controls.decide).toHaveBeenCalledWith(['s1'], { kind: 'link', targetId }));
    expect(await screen.findByText('1 record will be linked to the existing record.')).toBeTruthy();
  });

  it('only lets records be left as is while undoing', async () => {
    const lost = { sourceId: 's1', sobject: 'Account', name: 'Acme', state: 'unknown', action: 'insert' };
    const { controls } = await showRun({ run: { phase: 'undoing', status: 'idle' }, totals: { undone: 3, unknown: 1 }, unsettled: [lost] });
    expect(brandButtons()).toEqual([]);
    expect(queryButton('Create')).toBeNull();
    expect(queryButton('Match to existing')).toBeNull();
    await click(button('row Acme'));
    await click(button('Leave as is'));
    await waitFor(() => expect(controls.decide).toHaveBeenCalledWith(['s1'], { kind: 'skip' }));
  });

  it('can finish an undo with nothing left to undo', async () => {
    const { controls } = await showRun({ run: { phase: 'undoing', status: 'idle' }, totals: { undone: 3 } });
    await click(button('Finish undo'));
    expect(controls.undo).toHaveBeenCalledTimes(1);
  });
});
