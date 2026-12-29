import type {
  HistoryGap,
  LedgerReference,
  MigrationRecipe,
  ObjectPlan,
  ObjectSettings,
  PlanProblem,
  ReferenceState,
  StoredMasks,
  WriteMode,
} from '@jetstream/data-migration-engine';
import { DEFAULT_OBJECT_SETTINGS, normalizeRecipe } from '@jetstream/data-migration-engine';
import type { SalesforceOrgUi } from '@jetstream/types';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MigrationResolve } from '../MigrationResolve';
import type { MigrationRunHandle } from '../useMigrationRun';

const { fireToast, confirm } = vi.hoisted(() => ({ fireToast: vi.fn(), confirm: vi.fn(async (_options: unknown) => true) }));

// The shared state asks the server who is signed in as soon as it is loaded
vi.mock('@jetstream/ui/app-state', () => ({}));
vi.mock('@jetstream/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui')>()),
  fireToast,
  ConfirmationModalPromise: confirm,
  RecordLookupCombobox: ({ onChange }: { onChange: (id: string | null, record?: { id: string; label: string } | null) => void }) => (
    <>
      <button onClick={() => onChange('a01000000000002AAA', { id: 'a01000000000002AAA', label: 'West' })}>Pick West</button>
      <button onClick={() => onChange('a01000000000003AAA')}>Type an Id</button>
    </>
  ),
}));
vi.mock('../data/migration-registry', () => ({ countIdMapByObject: vi.fn(async () => ({})) }));
vi.mock('../MigrationGrid', () => ({
  MigrationGrid: ({ onSelectedKeysChange }: { onSelectedKeysChange?: (keys: Set<string>) => void }) => (
    <button onClick={() => onSelectedKeysChange?.(new Set(['source-1']))}>Grid</button>
  ),
  toGridValue: String,
}));

const field = (name: string, label: string, others = {}) => ({
  name,
  label,
  type: 'string',
  filterable: true,
  nameField: false,
  createable: true,
  ...others,
});
const contactDescribe = { name: 'Contact', fields: [field('Name', 'Name', { nameField: true }), field('Key__c', 'Key', { unique: true })] };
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
  targetOrg = null,
  historyGaps = [],
  problems = [],
  settings = {},
  assertCanRead = async () => undefined,
  order = ['Contact'],
  openReferences = Object.entries(references).flatMap(([sobject, counts]) =>
    Object.keys(counts)
      .filter((state) => state !== 'resolved')
      .map((state) => ({ sourceId: sobject, sobject, state: state as ReferenceState, usedBy: { 'Contact.AccountId': 1 } })),
  ),
  getHistoryGaps = async () => historyGaps,
  readProblems = [],
  masked,
  plan = {},
  onEditSelection,
}: {
  recipe?: Record<string, unknown>;
  references?: Record<string, Partial<Record<ReferenceState, number>>>;
  savingSettings?: boolean;
  initialSobject?: string;
  hasStoredFieldChanges?: boolean;
  sourceOrg?: SalesforceOrgUi | null;
  targetOrg?: SalesforceOrgUi | null;
  historyGaps?: HistoryGap[];
  problems?: PlanProblem[];
  settings?: Partial<ObjectSettings>;
  assertCanRead?: () => Promise<void>;
  /** Objects in the order they are written */
  order?: string[];
  openReferences?: Partial<LedgerReference>[];
  onEditSelection?: () => void;
  getHistoryGaps?: () => Promise<HistoryGap[]>;
  /** What keeps the records from being read once an object is added */
  readProblems?: PlanProblem[];
  /** How the stored records were masked */
  masked?: Record<string, StoredMasks>;
  plan?: Partial<ObjectPlan>;
}) {
  const stageController = {
    applyStoredFieldChanges: vi.fn(),
    resolve: vi.fn(),
    extractMore: vi.fn(),
    confirmInserts: vi.fn(),
    overrideReference: vi.fn(),
  };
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
        order,
        problems,
        objects: Object.fromEntries(
          order.map((sobject) => [
            sobject,
            {
              sobject,
              label: sobject,
              settings: { ...DEFAULT_OBJECT_SETTINGS, ...settings },
              fields: [{ source: 'AccountId' }],
              dropped: [],
              candidateFields: [],
              composedFields: {},
              masks: [],
              queryFields: [],
              ...plan,
            },
          ]),
        ),
      },
      describes: { source: { Contact: contactDescribe }, target: { Contact: contactDescribe } },
      canMatchPreviousRun: true,
      getHistoryGaps,
      getReadProblems: async () => readProblems,
      hasStoredFieldChanges: async () => hasStoredFieldChanges,
      assertCanRead,
      describeReference: async () => ({ source: accountDescribe, target: accountDescribe }),
      orgs: { source: null, target: null },
    },
    db: {
      iterateReferences: vi.fn(async (_filter: unknown, onPage: (page: Partial<LedgerReference>[]) => Promise<void>) =>
        onPage(openReferences),
      ),
    },
    run: { extract: { masked, nodesDone: ['root'], done: true }, stats: {} },
    records: { Contact: { pending: 5 } },
    references,
    busy: null,
    savingSettings,
    revision: 0,
    sourceOrg,
    targetOrg,
    runStage,
    updateRecipe,
    refresh,
  } as unknown as MigrationRunHandle;
  const getElement = (changes: Partial<MigrationRunHandle> = {}) => (
    <MigrationResolve
      migration={{ ...migration, ...changes }}
      headerActions={document.body}
      hasStartedWriting={false}
      maxRecords={2000}
      initialSobject={initialSobject}
      onShowResults={vi.fn()}
      onEditSelection={onEditSelection}
      onContinue={vi.fn()}
    />
  );
  const { rerender } = render(getElement());
  /** What the hook does after a change: the same migration with other data */
  const change = (changes: Partial<MigrationRunHandle>) => rerender(getElement(changes));
  return { stageController, runStage, updateRecipe, refresh, change };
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
    expect(await screen.findByText('No issues found. Continue to review.')).toBeTruthy();
    await waitFor(() => expect(getContinue().disabled).toBe(false));
  });

  it('does not go on until the record for a fixed rule is selected, and leads to where it is', async () => {
    renderStep({ recipe: { references: { Account: { onUnresolved: 'fixed' } } }, references: { Account: { unresolved: 3 } } });
    expect(getContinue().disabled).toBe(true);
    expect(getContinue().title).toBe('Fix 1 error listed under Fix to continue');
    fireEvent.click(screen.getByRole('button', { name: /^Change: Account lookups/ }));
    await waitFor(() => expect(screen.getByTestId('migration-references-Account')).toBeTruthy());
    expect(screen.getByRole('tab', { name: /Account lookups/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('goes on with the defaults for lookups that were not found', async () => {
    renderStep({ references: { Account: { unresolved: 3 } } });
    expect(screen.getByText('Warnings (1)')).toBeTruthy();
    await waitFor(() => expect(getContinue().disabled).toBe(false));
  });

  it('waits for a change that is being saved', () => {
    renderStep({ savingSettings: true });
    // It would take the place of what is started after saving
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh matches' }).disabled).toBe(true);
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

  it('keeps the name of a target record that was picked, and only the Id of one that was typed', async () => {
    const { stageController } = renderStep({
      references: { Account: { unresolved: 3 } },
      initialSobject: 'Account',
      targetOrg: { uniqueId: 'target' } as SalesforceOrgUi,
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Grid' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick West' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use for 1 selected' }));
    await waitFor(() =>
      expect(stageController.overrideReference).toHaveBeenCalledWith('source-1', { id: 'a01000000000002AAA', label: 'West' }),
    );
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Pick West' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Grid' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick West' }));
    fireEvent.click(screen.getByRole('button', { name: 'Type an Id' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use for 1 selected' }));
    await waitFor(() =>
      expect(stageController.overrideReference).toHaveBeenLastCalledWith('source-1', { id: 'a01000000000003AAA', label: undefined }),
    );
  });

  it('moves focus to its heading when it opens', async () => {
    renderStep({});
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Match and configure' })));
  });

  it.each([
    // Nobody asked to refresh them, so what exists is not changed
    ['refresh' as const, { writeMode: 'insertIfAbsent', matchKeys: [{ kind: 'fields', fields: ['Code__c'] }, { kind: 'previousRun' }] }],
    ['create' as const, undefined],
    // Nobody was asked, so it is asked before the review
    [undefined, { writeMode: 'insertIfAbsent', matchKeys: [] }],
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
      // What the plan says about these settings
      problems: [{ severity: 'error', sobject: 'Contact', message: 'Nothing to match on', code: 'MATCH_KEY_MISSING' }],
      recipe: { setup: { action: 'refresh', offersSameId: true } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Match on the same record Id' }));
    const changed = updateRecipe.mock.calls[0][0]({ objects: {} } as unknown as MigrationRecipe);
    expect(changed.objects.Contact.matchKeys).toEqual([{ kind: 'sameId' }]);
  });

  describe.each<WriteMode>(['create', 'upsert', 'update', 'insertIfAbsent', 'useExisting'])('with the action %s', (writeMode) => {
    const settings: ObjectSettings = {
      ...DEFAULT_OBJECT_SETTINGS,
      writeMode,
      matchKeys: [{ kind: 'fields', fields: ['Name'] }, { kind: 'previousRun' }],
      onAmbiguous: writeMode === 'update' || writeMode === 'useExisting' ? 'oldest' : 'createNew',
      constants: { Name: 'Fixed' },
      valueMap: { Key__c: { a: 'b' } },
      masks: [{ field: 'Key__c', kind: 'none' }],
    };
    const pick = (label: string | RegExp, name: RegExp) => {
      fireEvent.click(screen.getByLabelText(label));
      fireEvent.click(screen.getByRole('option', { name }));
    };
    const actions = [/^Insert:/, /^Upsert:/, /^Update:/, /^Insert missing:/, /^Link to existing:/];
    const matching: [string, keyof ObjectSettings, () => void][] = [
      ['Match on', 'matchKeys', () => pick(/^\*? ?Match on/, /^Key/)],
      ['Match on the record Id', 'matchKeys', () => pick(/^\*? ?Match on/, /^Same record Id/)],
      ['Remove the other match keys', 'matchKeys', () => fireEvent.click(screen.getByRole('button', { name: 'Remove' }))],
      ['If multiple records match', 'onAmbiguous', () => pick('If multiple records match', /most recent/i)],
    ];

    it.each<[string, keyof ObjectSettings, () => void]>([
      ...actions
        .filter((_name, i) => ['create', 'upsert', 'update', 'insertIfAbsent', 'useExisting'][i] !== writeMode)
        .map((name): [string, keyof ObjectSettings, () => void] => [`Action ${name}`, 'writeMode', () => pick('Action', name)]),
      ...(writeMode === 'create' ? [] : matching),
      [
        'a value change',
        'constants',
        () => fireEvent.click(within(screen.getByText(/Name is always set to/).closest('.slds-pill') as HTMLElement).getByRole('button')),
      ],
      [
        'Exclude',
        'fields',
        () => {
          fireEvent.click(screen.getByRole('button', { name: /^1 of 1 fields/ }));
          fireEvent.click(screen.getByRole('button', { name: 'Exclude Key' }));
        },
      ],
    ])('%s only changes %s', async (_control, changed, use) => {
      const plan = { fields: [{ source: 'Key__c', target: 'Key__c', label: 'Key' }] } as unknown as Partial<ObjectPlan>;
      const { updateRecipe } = renderStep({ settings, plan });
      use();
      await waitFor(() => expect(updateRecipe).toHaveBeenCalledOnce());
      const after = updateRecipe.mock.calls[0][0]({ objects: { Contact: settings } } as unknown as MigrationRecipe).objects.Contact;
      const keys = Object.keys(settings) as (keyof ObjectSettings)[];
      expect(keys.filter((key) => JSON.stringify(after[key]) !== JSON.stringify(settings[key]))).toEqual([changed]);
    });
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

  describe('the table of objects', () => {
    const getToggle = (name: string) => screen.getByRole('button', { name });

    it('has a row for each object in the order they are written, closed when there are several', () => {
      const order = ['Account', 'Contact', ...Array.from({ length: 58 }, (_, i) => `Object${i}__c`)];
      renderStep({ order });
      const table = screen.getByTestId('migration-object-table');
      const headers = Array.from(table.querySelectorAll('tbody th[scope="row"] button'), ({ textContent }) => textContent);
      expect(headers).toEqual(order);
      expect(screen.getAllByRole('columnheader').map(({ textContent }) => textContent)).toEqual([
        'Object',
        'Records',
        'Action',
        'Match on',
        'Exceptions',
      ]);
      expect(screen.queryByLabelText('Action')).toBeNull();
      const row = screen.getByTestId('migration-object-row-Contact');
      expect(Array.from(row.querySelectorAll('td'), ({ textContent }) => textContent)).toEqual([
        '5',
        'Insert',
        'Existing records are not checked',
        'None',
      ]);
    });

    it('keeps a row open when the data is read again', async () => {
      const { change } = renderStep({ order: ['Account', 'Contact'] });
      expect(getToggle('Contact').getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(getToggle('Contact'));
      expect(getToggle('Contact').getAttribute('aria-expanded')).toBe('true');
      expect(document.getElementById(getToggle('Contact').getAttribute('aria-controls') ?? '')).toBeTruthy();
      change({ revision: 1, records: { Contact: { pending: 6 } } });
      expect(screen.getByTestId('migration-object-Contact')).toBeTruthy();
      expect(screen.queryByTestId('migration-object-Account')).toBeNull();
      fireEvent.click(getToggle('Contact'));
      expect(screen.queryByTestId('migration-object-Contact')).toBeNull();
      await waitFor(() => expect(getContinue().disabled).toBe(false));
    });

    it('opens the row of an error, and lists every error above the table', async () => {
      renderStep({
        order: ['Account', 'Contact'],
        problems: [{ severity: 'error', sobject: 'Contact', message: 'Nothing to match on' }],
      });
      const blockers = screen.getByTestId('migration-blockers');
      expect(blockers.compareDocumentPosition(screen.getByTestId('migration-object-table'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      fireEvent.click(screen.getByRole('button', { name: 'Change: Nothing to match on' }));
      await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('migration-object-Contact')));
      expect(screen.queryByTestId('migration-object-Account')).toBeNull();
      expect(screen.getByTestId('migration-object-row-Contact').textContent).toContain('1 error');
    });

    it('leads to the selection for an object that cannot be migrated at all', () => {
      const onEditSelection = vi.fn();
      renderStep({ problems: [{ severity: 'error', sobject: 'Missing__c', message: 'Does not exist' }], onEditSelection });
      fireEvent.click(screen.getByRole('button', { name: 'Change the selection' }));
      expect(onEditSelection).toHaveBeenCalled();
    });

    it('opens the lookups to an object that is migrated as well, not its settings', async () => {
      renderStep({
        order: ['Account', 'Contact'],
        references: { Account: { unresolved: 3 } },
        openReferences: [{ sourceId: 'a', sobject: 'Account', state: 'unresolved', usedBy: { 'Contact.AccountId': 3 } }],
      });
      await waitFor(() => expect(screen.getByTestId('migration-object-row-Contact').textContent).toContain('3 lookups not found'));
      expect(screen.getByTestId('migration-object-row-Account').textContent).not.toContain('not found');
      fireEvent.click(screen.getByRole('button', { name: /^Change: Account lookups/ }));
      await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('migration-references-Account')));
    });
  });

  const MATCH_ON_NAME: Partial<ObjectSettings> = { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] };

  it('does not go on while a match field holds masked values, and says how to get past it', async () => {
    const onEditSelection = vi.fn();
    const masked = { Contact: { masks: [{ field: 'Name', kind: 'fakeName' as const }], composedFields: {} } };
    renderStep({ settings: MATCH_ON_NAME, masked, onEditSelection });
    expect(screen.getByTestId('migration-blockers').textContent).toContain('Contact.Name was masked when it was read');
    expect(screen.getByTestId('migration-object-row-Contact').textContent).toContain('1 error');
    fireEvent.click(screen.getByRole('button', { name: 'Read again with Edit selection' }));
    expect(onEditSelection).toHaveBeenCalled();
    // Also once the history has been looked at
    await waitFor(() => expect(screen.getByTestId('migration-blockers').textContent).not.toContain('Looking for'));
    expect(getContinue().disabled).toBe(true);
  });

  it('shows fields that are not copied and a match field that is not unique without opening the row', async () => {
    const plan = { dropped: [{ field: 'Missing__c', label: 'Missing', reason: 'Does not exist' }] } as Partial<ObjectPlan>;
    renderStep({ settings: MATCH_ON_NAME, order: ['Contact', 'Account'], plan });
    const row = screen.getByTestId('migration-object-row-Contact');
    expect(row.textContent).toContain('1 of 2 fields');
    expect(row.textContent).toContain('1 field not copied');
    expect(row.textContent).toContain('Match field not unique');
    expect(screen.getByTestId('migration-warnings').textContent).toContain('Name is not unique in the target org');
    await waitFor(() => expect(getContinue().disabled).toBe(false));
  });

  describe('adding an object to the migration', () => {
    const references = { Account: { unresolved: 3 } };
    const sourceOrg = { uniqueId: 'source' } as SalesforceOrgUi;
    const findAdd = () => screen.findByRole<HTMLButtonElement>('button', { name: 'Add Account to the migration' });

    it('is not offered while an error would keep the records from being read', async () => {
      const problems: PlanProblem[] = [{ severity: 'error', sobject: 'Contact', message: 'Wrong' }];
      renderStep({ references, initialSobject: 'Account', sourceOrg, problems });
      expect((await findAdd()).disabled).toBe(true);
      expect(screen.getByText('Fix the other errors first. Until then no records can be read.')).toBeTruthy();
      cleanup();
      renderStep({ references, initialSobject: 'Account', sourceOrg, problems: [{ ...problems[0], code: 'MATCH_KEY_MISSING' }] });
      expect((await findAdd()).disabled).toBe(false);
    });

    /** What the dialog says, without the parts that are the same for every action */
    async function getDialogText(recipe: Record<string, unknown>) {
      confirm.mockClear();
      renderStep({ references: { Account: { resolved: 2, unresolved: 3 } }, initialSobject: 'Account', sourceOrg, recipe });
      fireEvent.click(await findAdd());
      await waitFor(() => expect(confirm).toHaveBeenCalled());
      const { content } = confirm.mock.calls[0][0] as { content: ReactNode };
      cleanup();
      const { container } = render(<>{content}</>);
      return container.textContent;
    }

    it('says which action it gets and what that does to records that exist', async () => {
      const refreshed = await getDialogText({ setup: { action: 'refresh' } });
      expect(refreshed).toContain('Action: Insert missing, matched on Code__c, then previously migrated records.');
      expect(refreshed).toContain('Existing records are not changed');
      expect(refreshed).not.toContain('Upsert to avoid duplicates');

      const copied = await getDialogText({ setup: { action: 'create' } });
      expect(copied).toContain('Action: Insert.');
      expect(copied).toContain('also of the 2 that already exist in the target org');

      const matchKeys = [{ kind: 'fields', fields: ['Code__c'] }];
      const own = await getDialogText({ objects: { Account: { writeMode: 'upsert', matchKeys } }, setup: { action: 'refresh' } });
      expect(own).toContain('Action: Upsert, matched on Code__c.');
      expect(own).toContain('are overwritten with the values of the source org');

      const unanswered = await getDialogText({ setup: {} });
      expect(unanswered).toContain('Choose what existing records are matched on');
    });

    it('is blocked when the records do not fit in the plan, and says why', async () => {
      renderStep({ references: { Account: { resolved: 1000, unresolved: 995 } }, initialSobject: 'Account', sourceOrg });
      expect((await findAdd()).disabled).toBe(false);
      cleanup();
      renderStep({ references: { Account: { resolved: 1000, unresolved: 996 } }, initialSobject: 'Account', sourceOrg });
      expect((await findAdd()).disabled).toBe(true);
      expect(screen.getByText(/5 records are selected already, and 1,996 more is over the limit of 2,000 records/)).toBeTruthy();
    });

    it('says so at once when reading fails or is paused', async () => {
      const { runStage, updateRecipe } = renderStep({ references, initialSobject: 'Account', sourceOrg });
      const button = await findAdd();
      runStage.mockResolvedValue(false);
      fireEvent.click(button);
      await waitFor(() =>
        expect(fireToast).toHaveBeenCalledWith({
          type: 'error',
          message: 'Account was added to the migration, but its records were not read.',
        }),
      );
      expect(updateRecipe).toHaveBeenCalled();
    });

    it('says so when the setting was saved but the records were not read, also after a reload', async () => {
      const { stageController } = renderStep({
        references,
        recipe: { references: { Account: { mode: 'bringAlong' } } },
        sourceOrg,
      });
      expect(screen.getByTestId('migration-blockers').textContent).toContain(
        'Account was added to the migration, but its records have not been read',
      );
      expect(getContinue().disabled).toBe(true);
      const readNow = screen.getByRole<HTMLButtonElement>('button', { name: 'Read them now' });
      await waitFor(() => expect(readNow.disabled).toBe(false));
      fireEvent.click(readNow);
      await waitFor(() => expect(stageController.extractMore).toHaveBeenCalled());
    });

    it('saves nothing when the records could not be read with it', async () => {
      const readProblems: PlanProblem[] = [{ severity: 'error', sobject: 'Account', message: 'Account does not exist' }];
      const { updateRecipe, stageController, refresh } = renderStep({ references, initialSobject: 'Account', sourceOrg, readProblems });
      fireEvent.click(await findAdd());
      await waitFor(() => expect(refresh).toHaveBeenCalled());
      expect(updateRecipe).not.toHaveBeenCalled();
      expect(stageController.extractMore).not.toHaveBeenCalled();
    });
  });

  it('has a fixed record of another org settled before the review', async () => {
    const setup = { droppedConstants: { Contact: { Sponsor__c: '005000000000001AAA' } } };
    const { updateRecipe } = renderStep({ recipe: { setup } });
    expect(screen.getByTestId('migration-blockers').textContent).toContain(
      'Contact.Sponsor__c was set to 005000000000001AAA, a record of another org',
    );
    expect(getContinue().disabled).toBe(true);
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Remove the fixed value' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: /^Change: Contact.Sponsor__c was set to/ }));
    expect(screen.getByTestId('migration-field-fix')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove the fixed value' }));
    const change = updateRecipe.mock.calls[0][0];
    const recipe = { id: 'recipe', name: 'Recipe', roots: [{ id: 'root', sobject: 'Contact', via: { kind: 'root' }, children: [] }] };
    expect(normalizeRecipe(change(normalizeRecipe({ ...recipe, setup }))).setup).toEqual({});
    cleanup();
    const constants = { Sponsor__c: '005000000000002AAA' };
    renderStep({ recipe: { setup, objects: { Contact: { constants } } } });
    await waitFor(() => expect(getContinue().disabled).toBe(false));
  });

  it('does not ask for a user that only a lookup that is not copied would need', async () => {
    renderStep({
      recipe: { users: { onUnresolved: 'fixed' } },
      references: { User: { unresolved: 3 } },
      openReferences: [{ sourceId: 'u', sobject: 'User', state: 'unresolved', usedBy: { 'Contact.OwnerId': 3 } }],
    });
    await waitFor(() => expect(getContinue().disabled).toBe(false));
    fireEvent.click(screen.getByRole('tab', { name: /User lookups/ }));
    expect(screen.queryByText('Select a user to continue.')).toBeNull();
  });

  it('does not take a failed look at the history for an answer, and looks again when asked', async () => {
    const getHistoryGaps = vi.fn<() => Promise<HistoryGap[]>>().mockRejectedValueOnce(new Error('Storage failed')).mockResolvedValue([]);
    renderStep({ getHistoryGaps });
    expect(await screen.findByText(/Storage failed/)).toBeTruthy();
    expect(getContinue().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(getContinue().disabled).toBe(false));
    expect(getHistoryGaps).toHaveBeenCalledTimes(2);
  });

  it('shows what blocks the review for as long as the button is disabled, and nothing once it is not', async () => {
    const { change } = renderStep({});
    expect(getContinue().disabled).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('Looking for records that were migrated before');
    await waitFor(() => expect(getContinue().disabled).toBe(false));
    expect(screen.getByRole('status').textContent).toContain('No issues found. Continue to review.');
    change({ savingSettings: true });
    expect(getContinue().disabled).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('Saving changes');
    // Not known yet for the new settings, so there is no moment in which the review could be opened
    change({ revision: 1 });
    expect(getContinue().disabled).toBe(true);
    await waitFor(() => expect(getContinue().disabled).toBe(false));
  });

  it('keeps focus with the lookups after a target record is saved', async () => {
    const { stageController } = renderStep({
      references: { Account: { unresolved: 3 } },
      targetOrg: { uniqueId: 'target' } as SalesforceOrgUi,
    });
    // The step takes focus once when it opens, which is over by the time a user gets here
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Match and configure' })));
    fireEvent.click(screen.getByRole('tab', { name: /Account lookups/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Grid' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick West' }));
    const use = screen.getByRole('button', { name: 'Use for 1 selected' });
    use.focus();
    fireEvent.click(use);
    await waitFor(() => expect(stageController.overrideReference).toHaveBeenCalled());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('migration-references-Account')));
  });
});
