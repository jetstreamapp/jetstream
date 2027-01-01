import { MemoryLedger, MemoryStagingStore, normalizeRecipe } from '@jetstream/data-migration-engine';
import { act, renderHook, waitFor } from '@testing-library/react';
import { findBlockingMigration, getRunSummary, openRun, patchRunSummary } from '../data/migration-registry';
import { useMigrationRun } from '../useMigrationRun';

vi.hoisted(() => {
  // The `@jetstream/ui` barrel reads `ResizeObserver` while it is being evaluated
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

const kind = vi.hoisted(() => ({ isSandbox: false }));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return {
    applicationCookieState: atom({ defaultApiVersion: 'v68.0' }),
    salesforceOrgsState: atom(['source', 'target', 'sandbox'].map((uniqueId) => ({ uniqueId, organizationId: uniqueId, label: uniqueId }))),
  };
});
vi.mock('@jetstream/shared/data', () => ({ clearCacheForOrg: vi.fn() }));
vi.mock('../data/jetstream-org-client', () => ({
  JetstreamOrgClient: class {
    constructor(private org: { organizationId: string; label: string }) {}
    info = async () => ({
      orgId: this.org.organizationId,
      label: this.org.label,
      isSandbox: kind.isSandbox || this.org.label === 'sandbox',
    });
    describe = async (name: string) => ({ name, fields: [], childRelationships: [] });
    describeGlobal = async () => [];
  },
}));
const lock = vi.hoisted(() => ({ held: false }));
vi.mock('../data/run-lock', async (importOriginal) => ({
  withStatusLock: (await importOriginal<typeof import('../data/run-lock')>()).withStatusLock,
  withWriteLock: async (_runId: string, findBlocker: () => Promise<unknown>, work: () => Promise<unknown>) => {
    const blocker = await findBlocker();
    if (!blocker) {
      await work();
    }
    return blocker;
  },
  withRunLock: async (_runId: string, work: () => unknown) => {
    lock.held = true;
    try {
      return { acquired: true, result: await work() };
    } finally {
      lock.held = false;
    }
  },
}));
vi.mock('../data/migration-registry', () => ({
  findBlockingMigration: vi.fn(async () => null),
  getRunSummary: vi.fn(),
  openRun: vi.fn(),
  patchRunSummary: vi.fn(),
  sumByState: () => ({}),
  idMapStore: {},
}));

function mockRun() {
  const recipe = normalizeRecipe({
    id: 'recipe',
    name: 'Test',
    roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [] }],
  });
  const ledger = new MemoryLedger('run', recipe);
  const updateRecipe = vi.fn();
  const db = Object.assign(ledger, { close: vi.fn(), updateRecipe });
  vi.mocked(openRun).mockReturnValue(db as unknown as ReturnType<typeof openRun>);
  vi.mocked(getRunSummary).mockResolvedValue({
    id: 'run',
    sourceOrgUniqueId: 'source',
    targetOrgUniqueId: 'target',
  } as unknown as Awaited<ReturnType<typeof getRunSummary>>);
  return db;
}

describe('useMigrationRun', () => {
  beforeEach(() => {
    kind.isSandbox = false;
  });

  it('says why a new migration to production cannot be opened, and does not keep it open so it can be deleted', async () => {
    const db = mockRun();
    const { result } = renderHook(() => useMigrationRun('run'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.openError).toContain('target is not a sandbox');
    expect(result.current.controller).toBeNull();
    expect(db.close).toHaveBeenCalledTimes(1);
  });

  it('opens a stored migration read-only, and checks the target again on request', async () => {
    const db = mockRun();
    await db.patchRun({ sourceOrgId: 'source', targetOrgId: 'target' });
    const { result } = renderHook(() => useMigrationRun('run'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.openError).toBeNull();
    expect(result.current.controller?.readOnlyReason).toContain('target is not a sandbox');

    let saved = true;
    await act(async () => {
      saved = await result.current.updateRecipe((recipe) => recipe);
    });
    expect(saved).toBe(false);
    expect(result.current.error).toContain('target is not a sandbox');
    expect(db.updateRecipe).not.toHaveBeenCalled();

    kind.isSandbox = true;
    act(() => result.current.reopen());
    await waitFor(() => expect(result.current.controller?.readOnlyReason).toBeNull());
    expect(result.current.error).toBeNull();
  });

  it('goes on after a stage changed the settings itself, and still notices a change from another tab', async () => {
    const recipe = { id: 'recipe', name: 'Test', roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [] }] };
    const db = Object.assign(new MemoryLedger('run', recipe as never), new MemoryStagingStore(), { close: vi.fn() });
    vi.mocked(openRun).mockReturnValue(db as unknown as ReturnType<typeof openRun>);
    vi.mocked(getRunSummary).mockResolvedValue({
      id: 'run',
      sourceOrgUniqueId: 'source',
      targetOrgUniqueId: 'sandbox',
    } as unknown as Awaited<ReturnType<typeof getRunSummary>>);
    const { result } = renderHook(() => useMigrationRun('run'));
    await waitFor(() => expect(result.current.controller).not.toBeNull());

    const changeOwn = async () => {
      await db.patchRun({ recipeRevision: 1, recipe: result.current.controller?.recipe });
    };
    const next = vi.fn();
    await act(async () => {
      await result.current.runStage('Comparing', changeOwn);
      await result.current.runStage('Migrating', next);
    });
    expect(next).toHaveBeenCalledTimes(1);

    await db.patchRun({ recipeRevision: 2 });
    await act(async () => {
      await result.current.runStage('Migrating', next);
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does not write or undo next to another migration that is running, and still does what only reads', async () => {
    kind.isSandbox = true;
    mockRun();
    const { result } = renderHook(() => useMigrationRun('run'));
    await waitFor(() => expect(result.current.controller).not.toBeNull());
    vi.mocked(findBlockingMigration).mockResolvedValue({ id: 'other', name: 'First copy', reason: 'running' });
    const [stage, onAccepted] = [vi.fn(), vi.fn()];
    await act(async () => {
      await result.current.runStage('Writing', stage, { writes: 'load', onAccepted });
    });
    expect(stage).not.toHaveBeenCalled();
    expect(onAccepted).not.toHaveBeenCalled();
    expect(result.current.error).toContain('First copy');

    await act(async () => {
      await result.current.runStage('Undoing', stage, { writes: 'undo' });
    });
    expect(stage).not.toHaveBeenCalled();
    expect(result.current.error).toContain('First copy');
    // Only a running one is asked for, so an undo never waits for one that stopped
    expect(vi.mocked(findBlockingMigration).mock.calls.map(([, options]) => options)).toEqual([
      { onlyRunning: false },
      { onlyRunning: true },
    ]);

    await act(async () => {
      await result.current.runStage('Comparing', stage);
    });
    expect(stage).toHaveBeenCalledTimes(1);
    vi.mocked(findBlockingMigration).mockResolvedValue(null);
    await act(async () => {
      await result.current.runStage('Undoing', stage, { writes: 'undo' });
      await result.current.runStage('Writing', stage, { writes: 'load', onAccepted });
    });
    expect(stage).toHaveBeenCalledTimes(3);
    expect(onAccepted).toHaveBeenCalledTimes(1);
  });

  it('keeps the number of records that were sent without a result, also for the list', async () => {
    const db = mockRun();
    await db.patchRun({ sourceOrgId: 'source', targetOrgId: 'target', phase: 'loading', status: 'paused' });
    await db.putBatch({
      ...({ id: 'b1', sobject: 'Account', api: 'bulk', op: 'insert', purpose: 'load', state: 'sent', sentAt: 1 } as const),
      sourceIds: ['s1', 's2'],
    });
    await db.putRecords(
      ['s1', 's2'].map((sourceId) => ({
        ...({ sobject: 'Account', chunk: 0, row: 0, name: '', state: 'pending', action: 'insert', targetId: null, attempts: 0 } as const),
        sourceId,
      })),
    );
    const { result } = renderHook(() => useMigrationRun('run'));
    await waitFor(() => expect(result.current.inFlight).toBe(2));
    expect(patchRunSummary).toHaveBeenCalledWith('run', expect.objectContaining({ inFlight: 2 }));
  });

  it('saves where a stage stopped after the screen was left, before another tab can go on or delete it', async () => {
    kind.isSandbox = true;
    const db = mockRun();
    const { result, unmount } = renderHook(() => useMigrationRun('run'));
    await waitFor(() => expect(result.current.controller).not.toBeNull());
    let stop: () => void = () => undefined;
    let running: Promise<boolean> | undefined;
    await act(async () => {
      running = result.current.runStage('Migrating', async () => {
        await db.patchRun({ phase: 'loading', status: 'running' });
        await new Promise<void>((resolve) => (stop = resolve));
        await db.patchRun({ status: 'paused' });
      });
    });
    vi.mocked(patchRunSummary).mockClear();
    const saved: unknown[] = [];
    vi.mocked(patchRunSummary).mockImplementation(async (_runId, { phase, status }) => {
      saved.push({ phase, status, isLocked: lock.held, isOpen: !vi.mocked(db.close).mock.calls.length });
    });
    unmount();
    stop();
    await running;
    expect(saved).toEqual([{ phase: 'loading', status: 'paused', isLocked: true, isOpen: true }]);
    await waitFor(() => expect(db.close).toHaveBeenCalledTimes(1));
    vi.mocked(patchRunSummary).mockReset();
  });

  it('does not let a slow count overwrite the status that was saved after it', async () => {
    kind.isSandbox = true;
    const db = mockRun();
    const { result, unmount } = renderHook(() => useMigrationRun('run'));
    await waitFor(() => expect(result.current.controller).not.toBeNull());
    await waitFor(() => expect(result.current.revision).toBeGreaterThan(0));
    const saved: unknown[] = [];
    let release: () => void = () => undefined;
    const isSlow = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(patchRunSummary).mockImplementation(async (_runId, { status }) => {
      if (status === 'running') {
        await isSlow;
      }
      saved.push(status);
    });
    let running: Promise<boolean> | undefined;
    await act(async () => {
      running = result.current.runStage('Migrating', async () => {
        await db.patchRun({ phase: 'loading', status: 'running' });
        // What the progress of a stage does every few seconds
        void result.current.refresh();
        await new Promise((resolve) => setTimeout(resolve, 5));
        await db.patchRun({ status: 'paused' });
      });
    });
    unmount();
    setTimeout(release, 20);
    await running;
    await waitFor(() => expect(saved).toEqual(['running', 'paused']));
    vi.mocked(patchRunSummary).mockReset();
  });
});
