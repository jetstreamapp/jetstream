import type { SalesforceOrgUi } from '@jetstream/types';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRun } from '../data/migration-registry';
import { deleteUnwrittenRun, findRunToReplace, saveNameOnly } from '../data/replaced-migration';
import { DataMigration } from '../DataMigration';

vi.hoisted(() => {
  // The `@jetstream/ui` barrel reads `ResizeObserver` while it is being evaluated
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return {
    applicationCookieState: atom({ defaultApiVersion: 'v68.0' }),
    hasPaidPlanState: atom(true),
    isBrowserExtensionState: atom(false),
    salesforceOrgsState: atom(['source', 'target', 'other'].map((uniqueId) => ({ uniqueId, label: uniqueId }))),
    selectedOrgStateWithoutPlaceholder: atom({ uniqueId: 'other', label: 'other' }),
    useFeatureFlag: () => true,
    useOperationAccess: (key: string) => (denied.has(key) ? { allowed: false, deniedReason: `No ${key}` } : { allowed: true }),
  };
});
vi.mock('@jetstream/ui-core', async () => ({
  dataMigrationHandoffState: (await import('jotai')).atom(null),
  isValidWhereClause: () => true,
  ToolNotAvailable: ({ description }: { description?: string }) => <div data-testid="no-access">{description}</div>,
}));
const denied = vi.hoisted(() => new Set<string>());
const targetInfo = vi.hoisted(() => vi.fn());
vi.mock('../data/jetstream-org-client', () => ({
  JetstreamOrgClient: class {
    info = targetInfo;
  },
}));
vi.mock('../data/migration-registry', () => ({ createRun: vi.fn() }));
vi.mock('../data/replaced-migration', () => ({ deleteUnwrittenRun: vi.fn(), findRunToReplace: vi.fn(), saveNameOnly: vi.fn() }));
vi.mock('../migration-downloads', () => ({ readPackageZip: vi.fn() }));
vi.mock('../useMigrationRun', () => ({ PACKAGE_META_CHUNK: '_package-meta' }));
vi.mock('../MigrationHome', () => ({ MigrationHome: () => <div>Home</div> }));
vi.mock('../MigrationProject', () => ({
  MigrationProject: ({
    runId,
    onEditSelection,
    onReadAgain,
  }: {
    runId: string;
    onEditSelection: (selection: object) => void;
    onReadAgain: (recipe: object, source: object, target: object) => void;
  }) => (
    <div>
      <div data-testid="project">{runId}</div>
      <button
        onClick={() => onEditSelection({ recipe: {}, sourceOrgUniqueId: 'source', targetOrgUniqueId: 'target', replacesRunId: runId })}
      >
        Edit selection
      </button>
      <button
        onClick={() =>
          onReadAgain(
            { options: { maxRecords: 5, other: true } },
            { uniqueId: 'source', label: 'source' },
            { uniqueId: 'target', label: 'target' },
          )
        }
      >
        Read again
      </button>
    </div>
  ),
}));
vi.mock('../MigrationScope', () => ({
  MigrationScope: ({
    initialSourceOrg,
    initialTargetOrg,
    onStart,
    onCancel,
  }: {
    initialSourceOrg: SalesforceOrgUi;
    initialTargetOrg: SalesforceOrgUi;
    onStart: (recipe: object, source: SalesforceOrgUi, target: SalesforceOrgUi) => Promise<void>;
    onCancel: () => void;
  }) => (
    <div>
      <div data-testid="orgs">
        {initialSourceOrg.uniqueId} to {initialTargetOrg.uniqueId}
      </div>
      <button
        onClick={() =>
          Promise.resolve(onStart({}, initialSourceOrg, initialTargetOrg)).catch((ex) => {
            document.title = ex.message;
          })
        }
      >
        Read records
      </button>
      <button onClick={onCancel}>Cancel</button>
    </div>
  ),
}));

async function click(name: string) {
  await act(async () => fireEvent.click(screen.getByRole('button', { name })));
}

describe('DataMigration edit selection', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    targetInfo.mockResolvedValue({ orgId: '00Dtgt', label: 'target', isSandbox: true });
    vi.mocked(saveNameOnly).mockResolvedValue(false);
    vi.mocked(findRunToReplace).mockImplementation(async (runId, readsAgain = false) => ({ runId, readsAgain }));
    vi.mocked(deleteUnwrittenRun).mockResolvedValue(undefined);
    vi.mocked(createRun).mockResolvedValue({ runId: 'new', db: { close: vi.fn() } } as unknown as Awaited<ReturnType<typeof createRun>>);
    render(
      <MemoryRouter initialEntries={['/?migration=old']}>
        <DataMigration />
      </MemoryRouter>,
    );
    await click('Edit selection');
  });

  it('uses the orgs of the migration, not the org selected in the header', () => {
    expect(screen.getByTestId('orgs').textContent).toBe('source to target');
  });

  it('makes a migration that takes over from the old one, which is kept until then', async () => {
    await click('Read records');
    expect(createRun).toHaveBeenCalledWith({ options: { maxRecords: 100_000 } }, expect.objectContaining({ sourceOrgUniqueId: 'source' }), {
      runId: 'old',
      readsAgain: false,
    });
    expect(deleteUnwrittenRun).not.toHaveBeenCalled();
    expect(screen.getByTestId('project').textContent).toBe('new');
  });

  it('returns to the same migration when only its name was edited', async () => {
    vi.mocked(saveNameOnly).mockResolvedValue(true);
    await click('Read records');
    expect(createRun).not.toHaveBeenCalled();
    expect(screen.getByTestId('project').textContent).toBe('old');
  });

  it('deletes a migration that never finished reading, and takes over from the one before it', async () => {
    vi.mocked(findRunToReplace).mockResolvedValue({ runId: 'first' });
    await click('Read records');
    expect(vi.mocked(createRun).mock.calls[0][2]).toEqual({ runId: 'first' });
    expect(deleteUnwrittenRun).toHaveBeenCalledWith('old');
    expect(screen.getByTestId('project').textContent).toBe('new');
  });

  it('reads everything again when asked to', async () => {
    await click('Cancel');
    await click('Read again');
    expect(saveNameOnly).not.toHaveBeenCalled();
    expect(vi.mocked(createRun).mock.calls[0][0]).toEqual({ options: { maxRecords: 100_000, other: true } });
    expect(vi.mocked(createRun).mock.calls[0][2]).toEqual({ runId: 'old', readsAgain: true });
    expect(screen.getByTestId('project').textContent).toBe('new');
  });

  it.each([
    ['is production', { label: 'target', isSandbox: false }, 'target is not a sandbox'],
    ['does not say what it is', { label: 'target', isSandbox: null }, 'Could not confirm that target is a sandbox'],
  ])('creates nothing and keeps the old migration when the target %s', async (_name, info, message) => {
    targetInfo.mockResolvedValue(info);
    await click('Read records');
    expect(document.title).toContain(message);
    expect(createRun).not.toHaveBeenCalled();
    expect(deleteUnwrittenRun).not.toHaveBeenCalled();
  });

  it('returns to the unchanged migration on cancel', async () => {
    await click('Cancel');
    expect(createRun).not.toHaveBeenCalled();
    expect(deleteUnwrittenRun).not.toHaveBeenCalled();
    expect(screen.getByTestId('project').textContent).toBe('old');
  });
});

describe('DataMigration without write access', () => {
  afterEach(() => denied.clear());

  const open = (address: string) =>
    render(
      <MemoryRouter initialEntries={[address]}>
        <DataMigration />
      </MemoryRouter>,
    );

  it.each(['/', '/?migration=old'])('says why the tool is not available and opens nothing at %s', (address) => {
    denied.add('records.write');
    open(address);
    expect(screen.getByTestId('no-access').textContent).toBe('No records.write');
    expect(screen.queryByTestId('project')).toBeNull();
    expect(screen.queryByText('Home')).toBeNull();
  });

  it('opens for a member who only cannot delete', () => {
    denied.add('records.delete');
    open('/?migration=old');
    expect(screen.queryByTestId('no-access')).toBeNull();
    expect(screen.getByTestId('project').textContent).toBe('old');
  });
});
