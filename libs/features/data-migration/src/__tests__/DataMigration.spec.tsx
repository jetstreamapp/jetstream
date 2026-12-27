import type { SalesforceOrgUi } from '@jetstream/types';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRun, deleteRun, openRun } from '../data/migration-registry';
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
    useOperationAccess: () => ({ allowed: true }),
  };
});
vi.mock('../data/jetstream-org-client', () => ({ JetstreamOrgClient: class {} }));
vi.mock('../data/migration-registry', () => ({ createRun: vi.fn(), deleteRun: vi.fn(), openRun: vi.fn() }));
vi.mock('../migration-downloads', () => ({ readPackageZip: vi.fn() }));
vi.mock('../useMigrationRun', () => ({ PACKAGE_META_CHUNK: '_package-meta' }));
vi.mock('../MigrationHome', () => ({ MigrationHome: () => <div>Home</div> }));
vi.mock('../MigrationProject', () => ({
  MigrationProject: ({ runId, onEditSelection }: { runId: string; onEditSelection: (selection: object) => void }) => (
    <div>
      <div data-testid="project">{runId}</div>
      <button
        onClick={() => onEditSelection({ recipe: {}, sourceOrgUniqueId: 'source', targetOrgUniqueId: 'target', replacesRunId: runId })}
      >
        Edit selection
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
    onStart: (recipe: object, source: SalesforceOrgUi, target: SalesforceOrgUi) => void;
    onCancel: () => void;
  }) => (
    <div>
      <div data-testid="orgs">
        {initialSourceOrg.uniqueId} to {initialTargetOrg.uniqueId}
      </div>
      <button onClick={() => onStart({}, initialSourceOrg, initialTargetOrg)}>Read records</button>
      <button onClick={onCancel}>Cancel</button>
    </div>
  ),
}));

function mockStoredPhase(phase: string) {
  vi.mocked(openRun).mockReturnValue({ getRun: async () => ({ phase }), close: vi.fn() } as unknown as ReturnType<typeof openRun>);
}

async function click(name: string) {
  await act(async () => fireEvent.click(screen.getByRole('button', { name })));
}

describe('DataMigration edit selection', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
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

  it('deletes the old migration once the new one exists', async () => {
    mockStoredPhase('resolved');
    await click('Read records');
    expect(deleteRun).toHaveBeenCalledWith('old');
    expect(vi.mocked(createRun).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deleteRun).mock.invocationCallOrder[0]);
    expect(screen.getByTestId('project').textContent).toBe('new');
  });

  it('keeps the old migration when it wrote records in the meantime', async () => {
    mockStoredPhase('loading');
    await click('Read records');
    expect(deleteRun).not.toHaveBeenCalled();
    expect(screen.getByTestId('project').textContent).toBe('new');
  });

  it('returns to the unchanged migration on cancel', async () => {
    await click('Cancel');
    expect(createRun).not.toHaveBeenCalled();
    expect(deleteRun).not.toHaveBeenCalled();
    expect(screen.getByTestId('project').textContent).toBe('old');
  });
});
