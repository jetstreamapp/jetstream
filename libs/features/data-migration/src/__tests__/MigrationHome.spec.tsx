import { ConfirmationModalPromise } from '@jetstream/ui';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { deleteRun, getStoredRunStatus, listRuns, type MigrationRunSummary } from '../data/migration-registry';
import { MigrationHome } from '../MigrationHome';

vi.hoisted(() => {
  // The `@jetstream/ui` barrel reads `ResizeObserver` while it is being evaluated
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

vi.mock('@jetstream/ui', async (importOriginal) => ({ ...(await importOriginal<object>()), ConfirmationModalPromise: vi.fn() }));
vi.mock('@jetstream/ui-core', () => ({ ConfirmPageChange: () => null, OrgsCombobox: () => null }));
vi.mock('@jetstream/ui/app-state', () => ({}));
vi.mock('../data/migration-registry', () => ({
  deleteRun: vi.fn(),
  getStoredRunStatus: vi.fn(),
  getStorageEstimate: async () => ({ usedBytes: null, quotaBytes: null }),
  listIdMapPairs: async () => [],
  listRecipes: async () => [],
  listRuns: vi.fn(),
}));

const LISTED: MigrationRunSummary = {
  id: 'run',
  name: 'Accounts',
  sourceOrgUniqueId: 'source',
  sourceOrgLabel: 'Source',
  targetOrgUniqueId: 'target',
  targetOrgLabel: 'QA',
  phase: 'loading',
  status: 'paused',
  counts: { pending: 5 },
  createdAt: 1,
  updatedAt: 1,
};

async function showHome(listed: MigrationRunSummary = LISTED) {
  vi.mocked(listRuns).mockResolvedValue([listed]);
  await act(async () => {
    render(<MigrationHome orgs={[]} headerActions={null} canWrite onNew={vi.fn()} onOpen={vi.fn()} onLoadPackage={vi.fn()} />);
  });
}
const click = (name: string) => act(async () => fireEvent.click(screen.getByRole('button', { name })));

describe('MigrationHome delete', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(ConfirmationModalPromise).mockResolvedValue(false);
  });
  afterEach(cleanup);

  it('warns about sent records the list does not know of', async () => {
    vi.mocked(getStoredRunStatus).mockResolvedValue({ phase: 'loading', status: 'paused', counts: { pending: 5 }, inFlight: 5 });
    await showHome();
    await click('Delete Accounts');
    await click('Are you sure? Delete Accounts');
    expect(vi.mocked(ConfirmationModalPromise).mock.calls[0][0]?.content).toContain('5 records were sent to QA');
    expect(deleteRun).not.toHaveBeenCalled();
  });

  it('warns about written records when the list still says that nothing was written', async () => {
    vi.mocked(getStoredRunStatus).mockResolvedValue({ phase: 'loading', status: 'paused', counts: { created: 400 }, inFlight: 0 });
    await showHome({ ...LISTED, phase: 'resolved', status: 'idle' });
    await click('Delete Accounts');
    await click('Are you sure? Delete Accounts');
    expect(vi.mocked(ConfirmationModalPromise).mock.calls[0][0]?.content).toContain('400 migrated records stay in QA');
    expect(deleteRun).not.toHaveBeenCalled();
  });

  it.each([
    ['cannot be read', () => Promise.reject(new Error('Damaged'))],
    ['is gone', () => Promise.resolve(null)],
    ['has nothing to warn about', () => Promise.resolve({ phase: 'loaded', status: 'done', counts: {}, inFlight: 0 } as const)],
  ])('still asks what the list calls for when the stored migration %s', async (_name, read) => {
    vi.mocked(getStoredRunStatus).mockImplementation(read);
    await showHome({ ...LISTED, inFlight: 5 });
    await click('Delete Accounts');
    expect(ConfirmationModalPromise).toHaveBeenCalledTimes(1);
    expect(deleteRun).not.toHaveBeenCalled();
  });

  it('deletes one that wrote nothing after the second click', async () => {
    vi.mocked(getStoredRunStatus).mockResolvedValue({ phase: 'resolved', status: 'idle', counts: { pending: 5 }, inFlight: 0 });
    await showHome({ ...LISTED, phase: 'resolved', status: 'idle' });
    await click('Delete Accounts');
    await click('Are you sure? Delete Accounts');
    expect(ConfirmationModalPromise).not.toHaveBeenCalled();
    expect(deleteRun).toHaveBeenCalledWith('run');
  });
});

describe('MigrationHome list', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('follows a migration until it stops, and shows where it did', async () => {
    vi.useFakeTimers();
    const held = [{ name: 'jetstream-migration-run' }];
    vi.stubGlobal('navigator', { locks: { query: async () => ({ held }) } });
    await showHome({ ...LISTED, status: 'running' });
    expect(screen.getByText('Migrating (running)')).toBeTruthy();
    held.pop();
    vi.mocked(listRuns).mockResolvedValue([LISTED]);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByText('Migrating (paused)')).toBeTruthy();
    const calls = vi.mocked(listRuns).mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(20000));
    expect(listRuns).toHaveBeenCalledTimes(calls);
  });
});
