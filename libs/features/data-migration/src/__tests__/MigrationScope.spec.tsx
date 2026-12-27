import type { MigrationRecipe } from '@jetstream/data-migration-engine';
import { checkMigration, normalizeRecipe } from '@jetstream/data-migration-engine';
import type { SalesforceOrgUi } from '@jetstream/types';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { countIdMap } from '../data/migration-registry';
import { MigrationScope } from '../MigrationScope';

vi.hoisted(() => {
  // The `@jetstream/ui` barrel reads `ResizeObserver` while it is being evaluated
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

vi.mock('@jetstream/shared/data', () => ({
  clearCacheForOrg: vi.fn(),
  describeGlobal: vi.fn().mockResolvedValue({
    data: { sobjects: [{ name: 'Account', label: 'Account', keyPrefix: '001', queryable: true, createable: true }] },
  }),
  describeSObject: vi.fn().mockResolvedValue({ data: { name: 'Account', label: 'Account', fields: [], childRelationships: [] } }),
}));
vi.mock('@jetstream/data-migration-engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/data-migration-engine')>()),
  checkMigration: vi.fn(),
  countScopeNode: vi.fn().mockResolvedValue(10),
}));
vi.mock('@jetstream/ui-core', () => ({
  ConfirmPageChange: () => null,
  isValidWhereClause: () => true,
  OrgsCombobox: ({ label, selectedOrg }: { label: string; selectedOrg: SalesforceOrgUi | null }) => (
    <div data-testid={label}>{selectedOrg?.label}</div>
  ),
  SoqlFilterInput: ({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (value: string) => void }) => (
    <input id={id} aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return { applicationCookieState: atom({ defaultApiVersion: 'v68.0' }) };
});
vi.mock('../data/jetstream-org-client', () => ({ JetstreamOrgClient: class {} }));
vi.mock('../data/migration-registry', () => ({
  countIdMap: vi.fn(),
  getStorageEstimate: vi.fn().mockResolvedValue({ usedBytes: null, quotaBytes: null }),
}));

const source = { uniqueId: 'source', organizationId: '00D1', label: 'Production' } as SalesforceOrgUi;
const target = { uniqueId: 'target', organizationId: '00D2', label: 'UAT', orgIsSandbox: true } as SalesforceOrgUi;
const history = { writeMode: 'upsert' as const, matchKeys: [{ kind: 'previousRun' as const }] };

function createRecipe(objects: MigrationRecipe['objects'] = {}) {
  return normalizeRecipe({
    id: 'recipe',
    name: 'Test',
    roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root', where: "Industry = 'Technology'", limit: 10 }, children: [] }],
    objects,
  });
}

async function renderScope(props: Partial<ComponentProps<typeof MigrationScope>> = {}) {
  const onStart = vi.fn().mockResolvedValue(undefined);
  const headerActions = document.body.appendChild(document.createElement('div'));
  render(
    <MemoryRouter>
      <MigrationScope
        orgs={[source, target]}
        initialSourceOrg={source}
        initialTargetOrg={target}
        initialRecipe={createRecipe()}
        isEditing={false}
        headerActions={headerActions}
        headerStatus={null}
        canWrite
        maxRecords={2000}
        upgradeMaxRecords={null}
        onCancel={vi.fn()}
        onStart={onStart}
        {...props}
      />
    </MemoryRouter>,
  );
  await settle();
  return { onStart };
}

/** Lets counting and checking start and finish */
async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
}

function getReadButton() {
  return screen.getByRole<HTMLButtonElement>('button', { name: 'Read records' });
}

async function start(onStart: ReturnType<typeof vi.fn>): Promise<MigrationRecipe> {
  await act(async () => fireEvent.click(getReadButton()));
  return onStart.mock.calls[0][0];
}

describe('MigrationScope', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(countIdMap).mockResolvedValue(0);
    vi.mocked(checkMigration).mockResolvedValue({ problems: [], issues: [] } as unknown as Awaited<ReturnType<typeof checkMigration>>);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('keeps the filter and the limit while record Ids are shown', async () => {
    const { onStart } = await renderScope();
    fireEvent.click(screen.getByLabelText('Record Ids'));
    expect(getReadButton().disabled).toBe(true);
    expect(getReadButton().title).toBe('Enter the record Ids for Account');
    fireEvent.click(screen.getByLabelText('Filter', { selector: 'input[type=radio]' }));
    await settle();
    const recipe = await start(onStart);
    expect(recipe.roots[0].via).toEqual({ kind: 'root', where: "Industry = 'Technology'", limit: 10 });
  });

  it('blocks reading on an invalid limit instead of reading every record', async () => {
    await renderScope();
    fireEvent.change(screen.getByLabelText('Record limit'), { target: { value: '0' } });
    expect(screen.getByText('Enter a whole number above 0')).toBeTruthy();
    expect(getReadButton().disabled).toBe(true);
  });

  it('turns the previously migrated option of an edited migration off again', async () => {
    vi.mocked(countIdMap).mockResolvedValue(5);
    const { onStart } = await renderScope({ initialRecipe: createRecipe({ Account: history }), isEditing: true });
    const option = screen.getByLabelText<HTMLInputElement>(/^Update previously migrated records/);
    expect(option.checked).toBe(true);
    fireEvent.click(option);
    await settle();
    expect((await start(onStart)).objects.Account).toEqual({});
  });

  it('names an object the previously migrated option does not apply to', async () => {
    vi.mocked(countIdMap).mockResolvedValue(5);
    const { onStart } = await renderScope({ initialRecipe: createRecipe({ Account: { writeMode: 'create' } }) });
    expect(screen.getByTestId('migration-history-exceptions').textContent).toContain('Account');
    expect((await start(onStart)).objects.Account).toEqual({ writeMode: 'create' });
  });

  it('warns about a failed check without blocking, and checks again on request', async () => {
    vi.mocked(checkMigration).mockRejectedValueOnce(new Error('Session expired'));
    await renderScope();
    expect(screen.getByTestId('migration-scope-check').textContent).toContain('UAT could not be checked: Session expired');
    expect(getReadButton().disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    expect(screen.getByTestId('migration-scope-check').textContent).toContain('No issues found in UAT');
  });
});
