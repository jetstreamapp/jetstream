import type * as Engine from '@jetstream/data-migration-engine';
import { MemoryLedger, MigrationController, readPackageManifest } from '@jetstream/data-migration-engine';
import type { SalesforceOrgUi } from '@jetstream/types';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { createRun, deleteRun, idMapStore } from '../data/migration-registry';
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
    salesforceOrgsState: atom([]),
    selectedOrgStateWithoutPlaceholder: atom(null),
    useFeatureFlag: () => true,
    useOperationAccess: () => ({ allowed: true }),
  };
});
vi.mock('@jetstream/data-migration-engine', async (importOriginal) => ({
  ...(await importOriginal<typeof Engine>()),
  readPackageManifest: vi.fn(),
}));
vi.mock('../data/jetstream-org-client', () => ({
  JetstreamOrgClient: class {
    constructor(private org: SalesforceOrgUi) {}
    async info() {
      return { orgId: this.org.organizationId, label: 'Org', isSandbox: this.org.organizationId !== '00Dprd000000001AAA' };
    }
  },
}));
vi.mock('../data/migration-registry', () => ({
  createRun: vi.fn(),
  deleteRun: vi.fn(),
  openRun: vi.fn(),
  idMapStore: { get: vi.fn(), getEntries: vi.fn(), put: vi.fn(), remove: vi.fn() },
}));
vi.mock('@jetstream/ui-core', async () => ({
  dataMigrationHandoffState: (await import('jotai')).atom(null),
  isValidWhereClause: () => true,
  ToolNotAvailable: () => null,
}));
const heldLocks = vi.hoisted(() => new Set<string>());
vi.mock('../data/run-lock', () => ({
  withRunLock: async (runId: string, work: () => Promise<unknown>) => {
    if (heldLocks.has(runId)) {
      return { acquired: false };
    }
    heldLocks.add(runId);
    try {
      return { acquired: true, result: await work() };
    } finally {
      heldLocks.delete(runId);
    }
  },
}));
vi.mock('../migration-downloads', () => ({ readPackageZip: vi.fn() }));
vi.mock('../useMigrationRun', () => ({ PACKAGE_META_CHUNK: '_package-meta' }));
vi.mock('../MigrationProject', () => ({ MigrationProject: ({ runId }: { runId: string }) => <div data-testid="project">{runId}</div> }));
vi.mock('../MigrationScope', () => ({ MigrationScope: () => null }));
vi.mock('../MigrationHome', async () => {
  const { useState } = await import('react');
  return {
    MigrationHome: ({ onLoadPackage }: { onLoadPackage: (file: File, org: SalesforceOrgUi) => Promise<void> }) => {
      const [error, setError] = useState('');
      const load = (organizationId: string) =>
        onLoadPackage(new File([], 'package.zip'), { uniqueId: organizationId, organizationId, label: 'Org' } as SalesforceOrgUi).catch(
          (ex) => setError(ex.message),
        );
      return (
        <div>
          <button onClick={() => load('00Dsrc000000001AAA')}>Load into source</button>
          <button onClick={() => load('00Dtgt000000001AAA')}>Load into target</button>
          <button onClick={() => load('00Dprd000000001AAA')}>Load into production</button>
          <div data-testid="error">{error}</div>
        </div>
      );
    },
  };
});

describe('DataMigration load package', () => {
  beforeEach(() => {
    vi.mocked(readPackageManifest).mockResolvedValue({
      manifest: {
        source: { orgId: '00Dsrc000000001', label: 'Source' },
        recipe: { options: {} },
        keyPrefixes: {},
        objects: {},
      },
      sourceDescribes: {},
    } as unknown as Awaited<ReturnType<typeof readPackageManifest>>);
    vi.mocked(createRun).mockResolvedValue({
      runId: 'new',
      db: Object.assign(new MemoryLedger('new'), { writeChunk: vi.fn(), close: vi.fn() }),
    } as unknown as Awaited<ReturnType<typeof createRun>>);
    render(
      <MemoryRouter>
        <DataMigration />
      </MemoryRouter>,
    );
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it('refuses the org the package came from before a migration is created', async () => {
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Load into source' })));
    expect(screen.getByTestId('error').textContent).toContain('Select another target org');
    expect(createRun).not.toHaveBeenCalled();
    expect(deleteRun).not.toHaveBeenCalled();
  });

  it('refuses a production org before the package is read or a migration is created', async () => {
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Load into production' })));
    expect(screen.getByTestId('error').textContent).toContain('Org is not a sandbox');
    expect(readPackageManifest).not.toHaveBeenCalled();
    expect(createRun).not.toHaveBeenCalled();
  });

  it('opens the package with what is remembered of earlier migrations', async () => {
    const importPackage = vi.fn();
    const create = vi.spyOn(MigrationController, 'create').mockResolvedValue({ importPackage } as unknown as MigrationController);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Load into target' })));
    expect(create.mock.calls[0][0].idMap).toBe(idMapStore);
    expect(importPackage).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('project').textContent).toBe('new');
  });

  it('keeps other tabs off the migration while the package is read, and lets go before it is deleted', async () => {
    let lockedDuringImport = false;
    let lockedDuringDelete = true;
    const importPackage = vi.fn(async () => {
      lockedDuringImport = heldLocks.has('new');
      throw new Error('Damaged package');
    });
    vi.spyOn(MigrationController, 'create').mockResolvedValue({ importPackage } as unknown as MigrationController);
    vi.mocked(deleteRun).mockImplementation(async () => {
      lockedDuringDelete = heldLocks.has('new');
    });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Load into target' })));
    expect(lockedDuringImport).toBe(true);
    expect(deleteRun).toHaveBeenCalledWith('new');
    expect(lockedDuringDelete).toBe(false);
    expect(screen.getByTestId('error').textContent).toBe('Damaged package');
  });

  it('imports nothing when another tab got hold of the migration first', async () => {
    const create = vi.spyOn(MigrationController, 'create');
    heldLocks.add('new');
    vi.mocked(deleteRun).mockRejectedValue(new Error('Cannot be deleted'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Load into target' })));
    heldLocks.delete('new');
    expect(create).not.toHaveBeenCalled();
    expect(screen.getByTestId('error').textContent).toContain('open in another tab');
  });
});
