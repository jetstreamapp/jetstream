import type { ReferenceState } from '@jetstream/data-migration-engine';
import { DEFAULT_OBJECT_SETTINGS, normalizeRecipe } from '@jetstream/data-migration-engine';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MigrationResolve } from '../MigrationResolve';
import type { MigrationRunHandle } from '../useMigrationRun';

// The shared state asks the server who is signed in as soon as it is loaded
vi.mock('@jetstream/ui/app-state', () => ({}));
vi.mock('../data/migration-registry', () => ({ countIdMap: vi.fn() }));
vi.mock('../MigrationGrid', () => ({ MigrationGrid: () => <div>Grid</div>, toGridValue: String }));

function renderStep({
  recipe = {},
  references = {},
  savingSettings = false,
  initialSobject,
}: {
  recipe?: Record<string, unknown>;
  references?: Record<string, Partial<Record<ReferenceState, number>>>;
  savingSettings?: boolean;
  initialSobject?: string;
}) {
  const migration = {
    controller: {
      recipe: normalizeRecipe({
        id: 'recipe',
        name: 'Recipe',
        roots: [{ id: 'root', sobject: 'Contact', via: { kind: 'root' }, children: [] }],
        ...recipe,
      }),
      plan: {
        order: ['Contact'],
        problems: [],
        objects: { Contact: { sobject: 'Contact', label: 'Contact', settings: DEFAULT_OBJECT_SETTINGS, fields: [], dropped: [] } },
      },
      describes: { source: {}, target: {} },
      orgs: { source: null, target: null },
    },
    db: { iterateReferences: vi.fn(async () => undefined) },
    records: { Contact: { pending: 5 } },
    references,
    busy: null,
    savingSettings,
    revision: 0,
    sourceOrg: null,
    targetOrg: null,
  } as unknown as MigrationRunHandle;
  render(
    <MigrationResolve
      migration={migration}
      headerActions={document.body}
      hasStartedWriting={false}
      initialSobject={initialSobject}
      onShowResults={vi.fn()}
      onContinue={vi.fn()}
    />,
  );
}

const getContinue = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Continue to review' });

describe('MigrationResolve', () => {
  beforeAll(() => {
    // jsdom does no layout
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(cleanup);

  it('says so when there is nothing to do', () => {
    renderStep({ references: { User: { resolved: 2 } } });
    expect(screen.getByText('No issues found. Continue to review.')).toBeTruthy();
    expect(getContinue().disabled).toBe(false);
  });

  it('does not go on until the record for a fixed rule is selected, and leads to where it is', async () => {
    renderStep({ recipe: { references: { Account: { onUnresolved: 'fixed' } } }, references: { Account: { unresolved: 3 } } });
    expect(getContinue().disabled).toBe(true);
    expect(getContinue().title).toBe('Fix 1 error under Needs attention to continue');
    fireEvent.click(screen.getByRole('button', { name: /^Change: Account lookups/ }));
    await waitFor(() => expect(screen.getByTestId('migration-references-Account')).toBeTruthy());
    expect(screen.getByRole('tab', { name: /Account lookups/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('goes on with the defaults for lookups that were not found', () => {
    renderStep({ references: { Account: { unresolved: 3 } } });
    expect(screen.getByText('Needs attention (1)')).toBeTruthy();
    expect(getContinue().disabled).toBe(false);
  });

  it('waits for a change that is being saved', () => {
    renderStep({ savingSettings: true });
    expect(getContinue().disabled).toBe(true);
  });

  it('opens at the lookups or the object it is asked for', () => {
    renderStep({ references: { Account: { unresolved: 3 } }, initialSobject: 'Account' });
    expect(screen.getByTestId('migration-references-Account')).toBeTruthy();
    cleanup();
    renderStep({ references: { Account: { unresolved: 3 } }, initialSobject: 'Contact' });
    expect(document.activeElement).toBe(screen.getByTestId('migration-object-Contact'));
  });
});
