import type { SalesforceOrgUi } from '@jetstream/types';
import { ConfirmationModalPromise, fireToast } from '@jetstream/ui';
import { type DataMigrationHandoff, dataMigrationHandoffState } from '@jetstream/ui-core';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DataMigration } from '../DataMigration';
import type { QuerySelection } from '../query-selection';

const access = vi.hoisted(() => ({ canWrite: true }));

vi.mock('@jetstream/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui')>()),
  ConfirmationModalPromise: vi.fn(),
  fireToast: vi.fn(),
}));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return {
    applicationCookieState: atom({ defaultApiVersion: 'v68.0' }),
    hasPaidPlanState: atom(true),
    isBrowserExtensionState: atom(false),
    salesforceOrgsState: atom(['source', 'header'].map((uniqueId) => ({ uniqueId, label: uniqueId }))),
    selectedOrgStateWithoutPlaceholder: atom({ uniqueId: 'header', label: 'header' }),
    useFeatureFlag: () => true,
    useOperationAccess: () => ({ allowed: access.canWrite }),
  };
});
vi.mock('@jetstream/ui-core', async () => {
  const { atom } = await import('jotai');
  return { dataMigrationHandoffState: atom(null), isValidWhereClause: () => true, ToolNotAvailable: () => <div>No access</div> };
});
vi.mock('../data/jetstream-org-client', () => ({ JetstreamOrgClient: class {} }));
vi.mock('../data/migration-registry', () => ({ createRun: vi.fn() }));
vi.mock('../data/replaced-migration', () => ({}));
vi.mock('../migration-downloads', () => ({ readPackageZip: vi.fn() }));
vi.mock('../useMigrationRun', () => ({ PACKAGE_META_CHUNK: '_package-meta' }));
vi.mock('../MigrationHome', () => ({ MigrationHome: () => <div>Home</div> }));
vi.mock('../MigrationProject', () => ({ MigrationProject: ({ runId }: { runId: string }) => <div>Open {runId}</div> }));
vi.mock('../MigrationScope', () => ({
  MigrationScope: ({
    initialSourceOrg,
    initialTargetOrg,
    querySelection,
    onCancel,
  }: {
    initialSourceOrg: SalesforceOrgUi | null;
    initialTargetOrg: SalesforceOrgUi | null;
    querySelection?: QuerySelection;
    onCancel: () => void;
  }) => (
    <div>
      <div data-testid="scope">
        {JSON.stringify([initialSourceOrg?.uniqueId, initialTargetOrg, querySelection?.roots.map(({ via }) => via)])}
      </div>
      <button onClick={onCancel}>Cancel</button>
    </div>
  ),
}));

const createHandoff = (recordId = '001000000000001AAA'): DataMigrationHandoff => ({
  orgUniqueId: 'source',
  sobject: 'Account',
  recordIds: [recordId],
  includesDeleted: false,
  parsedQuery: { sObject: 'Account', fields: [{ type: 'Field', field: 'Id' }] },
});
const getScope = (recordId = '001000000000001AAA') => JSON.stringify(['source', null, [{ kind: 'root', ids: [recordId] }]]);

async function open(handoff: DataMigrationHandoff | null, { store = createStore(), address = '/' } = {}) {
  if (handoff) {
    store.set(dataMigrationHandoffState, handoff);
  }
  const view = await act(async () =>
    render(
      <StrictMode>
        <Provider store={store}>
          <MemoryRouter initialEntries={[address]}>
            <DataMigration />
          </MemoryRouter>
        </Provider>
      </StrictMode>,
    ),
  );
  return { store, ...view };
}

describe('DataMigration opened from Query Results', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    access.canWrite = true;
  });

  it('opens step 1 with the org the query ran in, not the one in the header, and no target', async () => {
    await open(createHandoff());
    expect(screen.getByTestId('scope').textContent).toBe(getScope());
    expect(ConfirmationModalPromise).not.toHaveBeenCalled();
  });

  it('uses the records once: opening the page again or refreshing it shows the list', async () => {
    const { store, unmount } = await open(createHandoff());
    expect(store.get(dataMigrationHandoffState)).toBeNull();
    unmount();
    const again = await open(null, { store });
    expect(screen.getByText('Home')).toBeTruthy();
    again.unmount();
    await open(null);
    expect(screen.getByText('Home')).toBeTruthy();
  });

  it('shows the list after leaving step 1', async () => {
    await open(createHandoff());
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })));
    expect(screen.getByText('Home')).toBeTruthy();
  });

  it('does not use another org when the one of the query is gone', async () => {
    await open({ ...createHandoff(), orgUniqueId: 'removed' });
    expect(screen.getByText('Home')).toBeTruthy();
    expect(fireToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('drops the records for a member who cannot write', async () => {
    access.canWrite = false;
    const { store } = await open(createHandoff());
    expect(screen.getByText('No access')).toBeTruthy();
    expect(store.get(dataMigrationHandoffState)).toBeNull();
  });

  it.each([true, false])('asks before it replaces a selection that was not started (%s)', async (confirmed) => {
    vi.mocked(ConfirmationModalPromise).mockResolvedValue(confirmed);
    const { store } = await open(createHandoff());
    await act(async () => store.set(dataMigrationHandoffState, createHandoff('001000000000002AAA')));
    expect(ConfirmationModalPromise).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('scope').textContent).toBe(getScope(confirmed ? '001000000000002AAA' : undefined));
  });

  it.each([true, false])('asks before it closes an open migration (%s)', async (confirmed) => {
    vi.mocked(ConfirmationModalPromise).mockResolvedValue(confirmed);
    await open(createHandoff(), { address: '/?migration=old' });
    expect(ConfirmationModalPromise).toHaveBeenCalledTimes(1);
    expect(!!screen.queryByText('Open old')).toBe(!confirmed);
    expect(!!screen.queryByTestId('scope')).toBe(confirmed);
  });
});
