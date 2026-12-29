import type { HistoryGap, MigrationRecipe, ObjectSettings, PlanProblem, ReferenceState } from '@jetstream/data-migration-engine';
import { DEFAULT_OBJECT_SETTINGS, normalizeRecipe } from '@jetstream/data-migration-engine';
import type { SalesforceOrgUi } from '@jetstream/types';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MigrationResolve } from '../MigrationResolve';
import type { MigrationRunHandle } from '../useMigrationRun';

// The shared state asks the server who is signed in as soon as it is loaded
vi.mock('@jetstream/ui/app-state', () => ({}));
vi.mock('@jetstream/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui')>()),
  ConfirmationModalPromise: async () => true,
}));
vi.mock('../data/migration-registry', () => ({ countIdMapByObject: vi.fn(async () => ({})) }));
vi.mock('../MigrationGrid', () => ({ MigrationGrid: () => <div>Grid</div>, toGridValue: String }));

const field = (name: string, label: string, others = {}) => ({
  name,
  label,
  type: 'string',
  filterable: true,
  nameField: false,
  createable: true,
  ...others,
});
const contactDescribe = { name: 'Contact', fields: [field('Key__c', 'Key', { unique: true })] };
const accountDescribe = {
  name: 'Account',
  fields: [field('Name', 'Account Name', { nameField: true }), field('Code__c', 'Code', { externalId: true, unique: true })],
};

function renderStep({
  recipe = {},
  references = {},
  savingSettings = false,
  initialSobject,
  hasStoredFieldChanges = false,
  sourceOrg = null,
  historyGaps = [],
  problems = [],
  settings = {},
  assertCanRead = async () => undefined,
}: {
  recipe?: Record<string, unknown>;
  references?: Record<string, Partial<Record<ReferenceState, number>>>;
  savingSettings?: boolean;
  initialSobject?: string;
  hasStoredFieldChanges?: boolean;
  sourceOrg?: SalesforceOrgUi | null;
  historyGaps?: HistoryGap[];
  problems?: PlanProblem[];
  settings?: Partial<ObjectSettings>;
  assertCanRead?: () => Promise<void>;
}) {
  const stageController = { applyStoredFieldChanges: vi.fn(), resolve: vi.fn(), extractMore: vi.fn(), confirmInserts: vi.fn() };
  const runStage = vi.fn(
    async (_label: string, stage: (controller: never) => Promise<unknown>) => (await stage(stageController as never), true),
  );
  const updateRecipe = vi.fn(async (_change: (recipe: MigrationRecipe) => MigrationRecipe) => true);
  const refresh = vi.fn(async () => undefined);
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
        problems,
        objects: {
          Contact: {
            sobject: 'Contact',
            label: 'Contact',
            settings: { ...DEFAULT_OBJECT_SETTINGS, ...settings },
            fields: [],
            dropped: [],
            masks: [],
            queryFields: [],
          },
        },
      },
      describes: { source: { Contact: contactDescribe }, target: { Contact: contactDescribe } },
      canMatchPreviousRun: true,
      getHistoryGaps: async () => historyGaps,
      hasStoredFieldChanges: async () => hasStoredFieldChanges,
      assertCanRead,
      describeReference: async () => ({ source: accountDescribe, target: accountDescribe }),
      orgs: { source: null, target: null },
    },
    db: { iterateReferences: vi.fn(async () => undefined) },
    records: { Contact: { pending: 5 } },
    references,
    busy: null,
    savingSettings,
    revision: 0,
    sourceOrg,
    targetOrg: null,
    runStage,
    updateRecipe,
    refresh,
  } as unknown as MigrationRunHandle;
  render(
    <MigrationResolve
      migration={migration}
      headerActions={document.body}
      hasStartedWriting={false}
      maxRecords={2000}
      initialSobject={initialSobject}
      onShowResults={vi.fn()}
      onContinue={vi.fn()}
    />,
  );
  return { stageController, updateRecipe, refresh };
}

const getContinue = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Continue to review' });

describe('MigrationResolve', () => {
  beforeAll(() => {
    // jsdom does no layout
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(cleanup);

  it('says so when there is nothing to do', async () => {
    renderStep({ references: { User: { resolved: 2 } } });
    expect(screen.getByText('No issues found. Continue to review.')).toBeTruthy();
    await waitFor(() => expect(getContinue().disabled).toBe(false));
  });

  it('does not go on until the record for a fixed rule is selected, and leads to where it is', async () => {
    renderStep({ recipe: { references: { Account: { onUnresolved: 'fixed' } } }, references: { Account: { unresolved: 3 } } });
    expect(getContinue().disabled).toBe(true);
    expect(getContinue().title).toBe('Fix 1 error under Needs attention to continue');
    fireEvent.click(screen.getByRole('button', { name: /^Change: Account lookups/ }));
    await waitFor(() => expect(screen.getByTestId('migration-references-Account')).toBeTruthy());
    expect(screen.getByRole('tab', { name: /Account lookups/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('goes on with the defaults for lookups that were not found', async () => {
    renderStep({ references: { Account: { unresolved: 3 } } });
    expect(screen.getByText('Needs attention (1)')).toBeTruthy();
    await waitFor(() => expect(getContinue().disabled).toBe(false));
  });

  it('waits for a change that is being saved', () => {
    renderStep({ savingSettings: true });
    expect(getContinue().disabled).toBe(true);
  });

  it('removes stored values that are excluded without waiting for the next step', async () => {
    const { stageController } = renderStep({ hasStoredFieldChanges: true });
    await waitFor(() => expect(stageController.applyStoredFieldChanges).toHaveBeenCalledTimes(1));
  });

  it('matches lookups on another field, and looks for them again', async () => {
    const { stageController, updateRecipe } = renderStep({
      references: { Account: { unresolved: 3 } },
      initialSobject: 'Account',
      sourceOrg: { uniqueId: 'source' } as SalesforceOrgUi,
    });
    await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Match on').value).toBe('Account Name (default)'));
    fireEvent.click(screen.getByLabelText('Match on'));
    fireEvent.click(await screen.findByText('Code (Code__c), unique'));
    await waitFor(() => expect(stageController.resolve).toHaveBeenCalledWith(['Account']));
    const changed = updateRecipe.mock.calls[0][0]({ objects: {}, references: {} } as unknown as MigrationRecipe);
    expect(changed.references.Account).toMatchObject({ matchFields: ['Code__c'] });
  });

  it.each([
    ['refresh' as const, { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Code__c'] }, { kind: 'previousRun' }] }],
    ['create' as const, undefined],
    // Nobody was asked, so it is asked before the review
    [undefined, { writeMode: 'upsert', matchKeys: [] }],
  ])('gives an object that is added the action of the migration: %s', async (action, expected) => {
    const { updateRecipe, stageController } = renderStep({
      recipe: { setup: { action } },
      references: { Account: { unresolved: 3 } },
      initialSobject: 'Account',
      sourceOrg: { uniqueId: 'source' } as SalesforceOrgUi,
    });
    fireEvent.click(await screen.findByTitle('Migrate these Account records instead of matching them'));
    await waitFor(() => expect(updateRecipe).toHaveBeenCalled());
    const current = normalizeRecipe({
      id: 'recipe',
      name: 'Recipe',
      roots: [{ id: 'root', sobject: 'Contact', via: { kind: 'root' }, children: [] }],
      setup: { action },
    });
    const changed = updateRecipe.mock.calls[0][0](current);
    expect(changed.references.Account.mode).toBe('bringAlong');
    expect(changed.options.maxRecords).toBe(2000);
    expect(changed.objects.Account).toEqual(expected);
    await waitFor(() => expect(stageController.extractMore).toHaveBeenCalled());
  });

  it('changes nothing when another tab has started writing, and shows that', async () => {
    const { stageController, updateRecipe, refresh } = renderStep({
      references: { Account: { unresolved: 3 } },
      initialSobject: 'Account',
      sourceOrg: { uniqueId: 'source' } as SalesforceOrgUi,
      assertCanRead: async () => {
        throw new Error('This migration has already written records');
      },
    });
    fireEvent.click(await screen.findByTitle('Migrate these Account records instead of matching them'));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(updateRecipe).not.toHaveBeenCalled();
    expect(stageController.extractMore).not.toHaveBeenCalled();
  });

  it('matches an added object on the same Id when the orgs share them, also if no other object does', async () => {
    const setup = { action: 'refresh' as const, useSameId: true };
    const { updateRecipe } = renderStep({
      recipe: { setup },
      references: { Account: { unresolved: 3 } },
      initialSobject: 'Account',
      sourceOrg: { uniqueId: 'source' } as SalesforceOrgUi,
    });
    fireEvent.click(await screen.findByTitle('Migrate these Account records instead of matching them'));
    await waitFor(() => expect(updateRecipe).toHaveBeenCalled());
    const roots = [{ id: 'root', sobject: 'Contact', via: { kind: 'root' }, children: [] }];
    const changed = updateRecipe.mock.calls[0][0](normalizeRecipe({ id: 'recipe', name: 'Recipe', roots, setup }));
    expect(changed.objects.Account.matchKeys).toEqual([{ kind: 'sameId' }, { kind: 'previousRun' }]);
  });

  it('does not go on until it is said what happens to records that were not migrated before', async () => {
    const gap = { sobject: 'Contact', missing: 4, total: 5, key: 'these' };
    const { updateRecipe, stageController } = renderStep({ historyGaps: [gap] });
    const insertRest = await screen.findByRole('button', { name: 'Insert the 4 not migrated before' });
    expect(getContinue().disabled).toBe(true);
    fireEvent.click(insertRest);
    await waitFor(() => expect(stageController.confirmInserts).toHaveBeenCalledWith(gap));
    // Never a setting, which would go along to other records and orgs
    expect(updateRecipe).not.toHaveBeenCalled();
  });

  it('offers the same record Id for a package that shares Ids with the target', async () => {
    const { updateRecipe } = renderStep({
      settings: { writeMode: 'upsert', matchKeys: [] },
      recipe: { setup: { action: 'refresh', offersSameId: true } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Match on the same record Id' }));
    const changed = updateRecipe.mock.calls[0][0]({ objects: {} } as unknown as MigrationRecipe);
    expect(changed.objects.Contact.matchKeys).toEqual([{ kind: 'sameId' }]);
  });

  it('also matches on the history when Upsert is chosen here', async () => {
    const { updateRecipe } = renderStep({ sourceOrg: { uniqueId: 'source' } as SalesforceOrgUi });
    fireEvent.click(screen.getByLabelText('Action'));
    fireEvent.click(await screen.findByRole('option', { name: /^Upsert/ }));
    const changed = updateRecipe.mock.calls[0][0]({ objects: {} } as unknown as MigrationRecipe);
    expect(changed.objects.Contact).toMatchObject({
      writeMode: 'upsert',
      matchKeys: [{ kind: 'fields', fields: ['Key__c'] }, { kind: 'previousRun' }],
    });
  });

  it('opens at the lookups or the object it is asked for', () => {
    renderStep({ references: { Account: { unresolved: 3 } }, initialSobject: 'Account' });
    expect(screen.getByTestId('migration-references-Account')).toBeTruthy();
    cleanup();
    renderStep({ references: { Account: { unresolved: 3 } }, initialSobject: 'Contact' });
    expect(document.activeElement).toBe(screen.getByTestId('migration-object-Contact'));
  });
});
