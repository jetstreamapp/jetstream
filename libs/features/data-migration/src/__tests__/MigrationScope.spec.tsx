import type { MatchKey, MigrationRecipe, OrgLineage, ScopeNode } from '@jetstream/data-migration-engine';
import { checkLineage, checkMigration, normalizeRecipe } from '@jetstream/data-migration-engine';
import type { SalesforceOrgUi } from '@jetstream/types';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { countIdMapByObject } from '../data/migration-registry';
import { MigrationScope } from '../MigrationScope';

vi.hoisted(() => {
  // The `@jetstream/ui` barrel reads `ResizeObserver` while it is being evaluated
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

/** The source org as the counts see it */
const org = vi.hoisted(() => ({
  count: vi.fn(),
  queryPages: vi.fn(),
  failsToDescribe: false,
  describe: {
    name: 'Account',
    label: 'Account',
    createable: true,
    updateable: true,
    childRelationships: [],
    fields: [
      { name: 'Id', label: 'Record ID', type: 'id' },
      {
        name: 'Name',
        label: 'Account Name',
        type: 'string',
        length: 255,
        nameField: true,
        createable: true,
        updateable: true,
        sortable: true,
      },
      { name: 'Email__c', label: 'Email', type: 'email', length: 80, nillable: true, createable: true, updateable: true, sortable: true },
      { name: 'CreatedDate', label: 'Created Date', type: 'datetime', sortable: true },
    ].map((field) => ({ referenceTo: [], picklistValues: [], filterable: true, ...field })),
  },
}));

vi.mock('@jetstream/shared/data', () => ({
  clearCacheForOrg: vi.fn(),
  describeGlobal: vi.fn().mockResolvedValue({
    data: { sobjects: [{ name: 'Account', label: 'Account', keyPrefix: '001', queryable: true, createable: true }] },
  }),
  describeSObject: vi.fn().mockResolvedValue({ data: org.describe }),
}));
vi.mock('@jetstream/data-migration-engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/data-migration-engine')>()),
  checkLineage: vi.fn(),
  checkMigration: vi.fn(),
}));
vi.mock('@jetstream/ui-core', () => ({
  ConfirmPageChange: () => null,
  isValidWhereClause: () => true,
  OrgsCombobox: ({
    label,
    selectedOrg,
    orgs,
    onSelected,
  }: {
    label: string;
    selectedOrg: SalesforceOrgUi | null;
    orgs: SalesforceOrgUi[];
    onSelected: (org: SalesforceOrgUi) => void;
  }) => (
    <div data-testid={label}>
      {selectedOrg?.label ??
        orgs.map((org) => (
          <button key={org.uniqueId} onClick={() => onSelected(org)}>
            Choose {org.label}
          </button>
        ))}
    </div>
  ),
  SoqlFilterInput: ({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (value: string) => void }) => (
    <input id={id} aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return { applicationCookieState: atom({ defaultApiVersion: 'v68.0' }) };
});
vi.mock('../data/jetstream-org-client', () => ({
  JetstreamOrgClient: class {
    describe = async (name: string) => {
      if (org.failsToDescribe) {
        throw new Error('No access');
      }
      return { ...org.describe, name };
    };
    count = org.count;
    queryPages = org.queryPages;
  },
}));
vi.mock('../data/migration-registry', () => ({
  countIdMapByObject: vi.fn(),
  getStorageEstimate: vi.fn().mockResolvedValue({ usedBytes: null, quotaBytes: null }),
}));

const source = { uniqueId: 'source', organizationId: '00D1', label: 'Production' } as SalesforceOrgUi;
const target = { uniqueId: 'target', organizationId: '00D2', label: 'UAT', orgIsSandbox: true } as SalesforceOrgUi;
const UNRELATED: OrgLineage = { relation: 'notProven', sourceIsSandbox: false, targetIsSandbox: true };
const HISTORY_KEY = { kind: 'previousRun' as const };
const COPIES: MigrationRecipe['setup'] = { action: 'create' };

function createRecipe(objects: MigrationRecipe['objects'] = {}, setup = COPIES) {
  return normalizeRecipe({
    id: 'recipe',
    name: 'Test',
    roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root', where: "Industry = 'Technology'", limit: 10 }, children: [] }],
    objects,
    setup,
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
    vi.mocked(countIdMapByObject).mockResolvedValue({});
    vi.mocked(checkLineage).mockResolvedValue(UNRELATED);
    org.count.mockResolvedValue(10);
    org.queryPages.mockImplementation(async (_soql: string, onPage: (records: { Id: string }[]) => Promise<void>) => onPage([]));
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

  it('chooses fields and masking before anything is read, without counting again', async () => {
    const { onStart } = await renderScope();
    const counted = org.count.mock.calls.length + org.queryPages.mock.calls.length;
    const fields = within(screen.getByTestId('migration-scope-fields'));
    const summary = fields.getByRole('button').textContent;
    fireEvent.click(fields.getByRole('button'));
    fireEvent.click(screen.getByRole('button', { name: 'Masking of Account Name: Not masked' }));
    fireEvent.click(screen.getByLabelText('Masking of Account Name'));
    // The name is required and cannot be left blank
    expect(screen.queryByRole('option', { name: 'Blank' })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: 'Scrambled text' }));
    fireEvent.click(screen.getByRole('button', { name: 'Exclude Email' }));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(fields.getByRole('button').textContent).not.toBe(summary);
    expect(fields.getByRole('button').textContent).toContain('1 masked');
    await settle();
    expect(org.count.mock.calls.length + org.queryPages.mock.calls.length).toBe(counted);
    expect((await start(onStart)).objects.Account).toEqual({
      masks: [{ field: 'Name', kind: 'scramble' }],
      fields: { mode: 'allExcept', names: ['Email__c'] },
    });
  });

  it('sorts a new limit by the newest records, and keeps the order of a recipe', async () => {
    const { onStart } = await renderScope({
      initialRecipe: normalizeRecipe({
        id: 'recipe',
        name: 'Test',
        roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [] }],
        setup: COPIES,
      }),
    });
    expect(screen.queryByLabelText('Sort by')).toBeNull();
    fireEvent.change(screen.getByLabelText('Record limit'), { target: { value: '5' } });
    expect(screen.getByLabelText<HTMLInputElement>('Sort by').value).toBe('Created Date');
    expect(screen.getByLabelText<HTMLInputElement>('Sort direction').value).toBe('Newest first');
    fireEvent.click(screen.getByLabelText('Sort by'));
    fireEvent.click(screen.getByRole('option', { name: 'Email' }));
    await settle();
    expect((await start(onStart)).roots[0].via).toEqual({ kind: 'root', limit: 5, orderBy: 'Email__c ASC NULLS LAST' });
  });

  it('shows an order it cannot edit as it is', async () => {
    const initialRecipe = createRecipe();
    initialRecipe.roots[0].via = { kind: 'root', limit: 10, orderBy: 'Name, CreatedDate DESC' };
    const { onStart } = await renderScope({ initialRecipe });
    expect(screen.getByLabelText<HTMLInputElement>('Sort by').value).toBe('Name, CreatedDate DESC');
    expect((await start(onStart)).roots[0].via).toEqual(initialRecipe.roots[0].via);
  });

  it('blocks reading on an invalid limit instead of reading every record', async () => {
    await renderScope();
    fireEvent.change(screen.getByLabelText('Record limit'), { target: { value: '0' } });
    expect(screen.getByText('Enter a whole number above 0')).toBeTruthy();
    expect(getReadButton().disabled).toBe(true);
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

  describe('masking', () => {
    const getMask = () => screen.getByLabelText<HTMLInputElement>(/^Mask email/);

    it('is on when production data is copied to a sandbox, says why, and can be turned off', async () => {
      const unknown = { ...target, orgIsSandbox: undefined } as SalesforceOrgUi;
      const { onStart } = await renderScope({ initialTargetOrg: unknown, orgs: [source, unknown] });
      expect(getMask().checked).toBe(true);
      expect(screen.getByTestId('migration-mask-reason')).toBeTruthy();
      fireEvent.click(getMask());
      expect(screen.queryByTestId('migration-mask-reason')).toBeNull();
      expect(screen.getByText(/^Production data is copied to a sandbox/)).toBeTruthy();
      await settle();
      const recipe = await start(onStart);
      expect(recipe.options.maskContactDetails).toBe(false);
      expect(recipe.setup?.isDefaultMasking).toBeUndefined();
    });

    it('is written to the recipe before anything is read', async () => {
      const { onStart } = await renderScope();
      const recipe = await start(onStart);
      expect(recipe.options.maskContactDetails).toBe(true);
      expect(recipe.setup?.isDefaultMasking).toBe(true);
    });

    it('goes by what the source org says it is, and is on when it does not say', async () => {
      vi.mocked(checkLineage).mockResolvedValue({ ...UNRELATED, sourceIsSandbox: true });
      await renderScope();
      expect(getMask().checked).toBe(false);
      cleanup();
      vi.mocked(checkLineage).mockResolvedValue({ relation: 'notProven', sourceIsSandbox: null, targetIsSandbox: null });
      await renderScope();
      expect(getMask().checked).toBe(true);
    });

    it('keeps the value of a recipe, and works a default out again', async () => {
      const recipe = createRecipe();
      await renderScope({ initialRecipe: { ...recipe, options: { ...recipe.options, maskContactDetails: false } } });
      expect(getMask().checked).toBe(false);
      cleanup();
      await renderScope({
        initialRecipe: {
          ...recipe,
          options: { ...recipe.options, maskContactDetails: false },
          setup: { action: 'create', isDefaultMasking: true },
        },
      });
      expect(getMask().checked).toBe(true);
    });
  });

  describe('what should happen in the target', () => {
    const NO_ANSWER = createRecipe({}, {});
    const getCreate = () => screen.getByLabelText<HTMLInputElement>(/^Create new copies \(Insert\)/);
    const getRefresh = () => screen.getByLabelText<HTMLInputElement>(/^Refresh records that already exist \(Upsert\)/);
    const getObjects = () => screen.getByTestId('migration-target-objects').textContent;

    it('has to be answered before reading when nothing is known about the orgs', async () => {
      const { onStart } = await renderScope({ initialRecipe: NO_ANSWER });
      expect([getCreate().checked, getRefresh().checked]).toEqual([false, false]);
      expect(getReadButton().disabled).toBe(true);
      expect(getReadButton().title).toBe('Choose what should happen in the target');
      fireEvent.click(getCreate());
      await settle();
      const recipe = await start(onStart);
      expect(recipe.objects.Account?.writeMode).toBeUndefined();
      expect(recipe.setup?.action).toBe('create');
    });

    it('never fills in the name, and says that it is not unique when it is chosen', async () => {
      const { onStart } = await renderScope({ initialRecipe: NO_ANSWER });
      fireEvent.click(getRefresh());
      await settle();
      expect(getReadButton().disabled).toBe(true);
      expect(getReadButton().title).toBe('Choose how Account records are matched');
      const picker = screen.getByLabelText<HTMLInputElement>(/Match Account on/);
      expect(picker.value).toBe('');
      fireEvent.click(picker);
      fireEvent.click(screen.getByRole('option', { name: /^Account Name/ }));
      await settle();
      expect(getObjects()).toContain('Name is not unique in the target org');
      expect((await start(onStart)).objects.Account).toEqual({
        writeMode: 'upsert',
        matchKeys: [{ kind: 'fields', fields: ['Name'] }, HISTORY_KEY],
      });
    });

    it('can insert the records of an object nothing identifies', async () => {
      const { onStart } = await renderScope({ initialRecipe: NO_ANSWER });
      fireEvent.click(getRefresh());
      await settle();
      fireEvent.click(screen.getByLabelText(/Match Account on/));
      fireEvent.click(screen.getByRole('option', { name: /^Insert: always insert/ }));
      await settle();
      expect((await start(onStart)).objects.Account).toEqual({ writeMode: 'create', matchKeys: [] });
    });

    it('proposes a refresh by record Id for a sandbox of the source, and can be changed', async () => {
      vi.mocked(checkLineage).mockResolvedValue({ ...UNRELATED, relation: 'sandboxOfSource' });
      const { onStart } = await renderScope({ initialRecipe: NO_ANSWER });
      expect(getRefresh().checked).toBe(true);
      expect(screen.getByTestId('migration-lineage').textContent).toContain('UAT is a sandbox of Production');
      expect(getObjects()).toContain('matched on the same record Id, then previously migrated records');
      const recipe = await start(onStart);
      expect(recipe.objects.Account).toEqual({ writeMode: 'upsert', matchKeys: [{ kind: 'sameId' }, HISTORY_KEY] });
      expect(recipe.setup?.isProposedAction).toBe(true);
      cleanup();
      // Opened for orgs it was not proposed for
      vi.mocked(checkLineage).mockResolvedValue(UNRELATED);
      await renderScope({ initialRecipe: recipe });
      expect(getRefresh().checked).toBe(false);
      expect(getReadButton().disabled).toBe(true);
    });

    it('only offers record Ids for two sandboxes of the same org', async () => {
      vi.mocked(checkLineage).mockResolvedValue({ relation: 'sharedOrigin', sourceIsSandbox: true, targetIsSandbox: true });
      const { onStart } = await renderScope({ initialRecipe: NO_ANSWER });
      expect(getRefresh().checked).toBe(false);
      fireEvent.click(getRefresh());
      await settle();
      expect(getReadButton().disabled).toBe(true);
      const sameId = screen.getByLabelText<HTMLInputElement>(/^Match on the same record Id/);
      expect(sameId.checked).toBe(false);
      fireEvent.click(sameId);
      await settle();
      const recipe = await start(onStart);
      expect(recipe.objects.Account.matchKeys).toEqual([{ kind: 'sameId' }, HISTORY_KEY]);
      cleanup();
      await renderScope({ initialRecipe: recipe, isEditing: true });
      expect(screen.getByLabelText<HTMLInputElement>(/^Match on the same record Id/).checked).toBe(true);
      expect(getReadButton().disabled).toBe(false);
    });

    it('does not carry the same record Id to another pair of orgs', async () => {
      vi.mocked(checkLineage).mockResolvedValue({ relation: 'sharedOrigin', sourceIsSandbox: true, targetIsSandbox: true });
      const matchKeys: MatchKey[] = [{ kind: 'sameId' }];
      const recipe = createRecipe(
        { Account: { writeMode: 'upsert', matchKeys } },
        { action: 'refresh', useSameId: true, filledIn: { Account: JSON.stringify(['upsert', matchKeys]) } },
      );
      // A saved recipe is opened without a target
      const { onStart } = await renderScope({ initialRecipe: recipe, initialTargetOrg: null });
      expect(onStart).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Choose UAT' }));
      await settle();
      expect(screen.getByLabelText<HTMLInputElement>(/^Match on the same record Id/).checked).toBe(false);
      expect(getReadButton().title).toBe('Choose how Account records are matched');
    });

    it('says that fields could not be read instead of that none is unique, and reads them again', async () => {
      org.failsToDescribe = true;
      await renderScope({ initialRecipe: createRecipe({}, { action: 'refresh' }) });
      expect(getReadButton().title).toBe('The fields of Account could not be read');
      expect(getObjects()).toContain('The fields of Account could not be read.');
      expect(getObjects()).not.toContain('No unique field was found');
      org.failsToDescribe = false;
      fireEvent.click(screen.getByRole('button', { name: 'Read the fields of Account again' }));
      await settle();
      expect(getObjects()).toContain('No unique field was found');
    });

    it('offers a way back when the match field of a recipe is masked', async () => {
      const matchKeys = [{ kind: 'fields' as const, fields: ['Email__c'] }];
      await renderScope({ initialRecipe: createRecipe({ Account: { writeMode: 'upsert', matchKeys } }) });
      expect(getObjects()).toContain('Email__c is masked');
      fireEvent.click(screen.getByRole('button', { name: 'Reset the action of Account' }));
      await settle();
      expect(getReadButton().disabled).toBe(false);
    });

    it('goes by history when there is any, and warns when copies are created again', async () => {
      vi.mocked(countIdMapByObject).mockResolvedValue({ Account: 5 });
      const { onStart } = await renderScope({ initialRecipe: NO_ANSWER });
      expect(screen.getByTestId('migration-history').textContent).toContain('Account (5)');
      fireEvent.click(getCreate());
      expect(screen.getByTestId('migration-target-action').textContent).toContain('copies are created again');
      fireEvent.click(getRefresh());
      await settle();
      expect((await start(onStart)).objects.Account).toEqual({ writeMode: 'upsert', matchKeys: [HISTORY_KEY] });
    });

    it('keeps the action of a recipe without asking, until it is reset', async () => {
      const update = { writeMode: 'update' as const, matchKeys: [{ kind: 'fields' as const, fields: ['Name'] }] };
      const { onStart } = await renderScope({ initialRecipe: createRecipe({ Account: update }, {}) });
      expect(getObjects()).toContain('Uses the settings of the recipe');
      expect(getObjects()).toContain('Name is not unique in the target org');
      expect(getReadButton().disabled).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Reset the action of Account' }));
      await settle();
      expect(getReadButton().title).toBe('Choose what should happen in the target');
      fireEvent.click(getCreate());
      await settle();
      expect((await start(onStart)).objects.Account).toEqual({});
    });
  });

  it('blocks a production target with the reason, before the target is checked', async () => {
    const production = { ...target, label: 'Live', orgIsSandbox: false, orgOrganizationType: 'Enterprise Edition' } as SalesforceOrgUi;
    await renderScope({ initialTargetOrg: production, orgs: [source, production] });
    expect(screen.getByText(/^Live is not a sandbox/)).toBeTruthy();
    expect(getReadButton().disabled).toBe(true);
    expect(getReadButton().title).toContain('Live is not a sandbox');
    expect(checkMigration).not.toHaveBeenCalled();
  });

  describe('size of the selection', () => {
    const accountIds = Array.from({ length: 10 }, (_, i) => `0010000000000${String(i).padStart(2, '0')}AAA`);

    function withContacts(via: Extract<ScopeNode['via'], { kind: 'root' }>) {
      return normalizeRecipe({
        id: 'recipe',
        name: 'Test',
        roots: [
          {
            id: 'root',
            sobject: 'Account',
            via,
            children: [{ id: 'contacts', sobject: 'Contact', via: { kind: 'child', field: 'AccountId' }, children: [] }],
          },
        ],
        setup: COPIES,
      });
    }

    function returnAccounts(ids: string[]) {
      org.queryPages.mockImplementation(async (_soql: string, onPage: (records: { Id: string }[]) => Promise<void>) =>
        onPage(ids.map((Id) => ({ Id }))),
      );
    }

    function countContacts(contacts: number) {
      org.count.mockImplementation(async (soql: string) => (soql.includes('FROM Contact') ? contacts : 10));
    }

    function getTotalText() {
      return screen.getByTestId('migration-scope-total').textContent;
    }

    it('counts the children of pasted Ids and says which Ids were not found', async () => {
      returnAccounts(accountIds.slice(0, 8));
      countContacts(1200);
      await renderScope({ initialRecipe: withContacts({ kind: 'root', ids: accountIds }) });
      expect(screen.getByTestId('migration-scope-node-Contact').textContent).toContain('1,200 records');
      expect(getTotalText()).toBe('1,208 records from 2 objects');
      expect(screen.getByText('2 Ids were not found or cannot be copied.')).toBeTruthy();
      expect(getReadButton().disabled).toBe(false);
    });

    it('blocks reading when the plan limit is certain to be exceeded', async () => {
      returnAccounts(accountIds);
      countContacts(1995);
      await renderScope({ initialRecipe: withContacts({ kind: 'root', ids: accountIds }), upgradeMaxRecords: 100_000 });
      expect(screen.getByText(/limited to 2,000 records per migration/).textContent).toContain('Select fewer records to continue');
      expect(screen.getByRole('link', { name: 'Upgrade' })).toBeTruthy();
      expect(getReadButton().disabled).toBe(true);
      expect(getReadButton().title).toBe('More than 2,000 records selected');
    });

    /** An order from a recipe that is not known to end in the record Id. Any other limit always picks the same records. */
    const ORDER_NOT_FIXED = 'Id, Name';

    it('blocks reading when the records a limit picks have too many children', async () => {
      returnAccounts(accountIds);
      countContacts(5000);
      await renderScope({ initialRecipe: withContacts({ kind: 'root', limit: 10 }) });
      expect(getTotalText()).toBe('5,010 records from 2 objects');
      expect(getReadButton().disabled).toBe(true);
    });

    it('warns without blocking when it depends on which records a limit picks', async () => {
      returnAccounts(accountIds);
      countContacts(5000);
      await renderScope({ initialRecipe: withContacts({ kind: 'root', limit: 10, orderBy: ORDER_NOT_FIXED }) });
      expect(getTotalText()).toBe('About 5,010 records from 2 objects');
      expect(screen.getByText(/limited to 2,000 records per migration/).textContent).toContain('Reading stops if');
      expect(getReadButton().disabled).toBe(false);
    });

    it('mentions the plan limit when the read may find more than was counted', async () => {
      returnAccounts(accountIds);
      countContacts(50);
      await renderScope({ initialRecipe: withContacts({ kind: 'root', limit: 10, orderBy: ORDER_NOT_FIXED }) });
      expect(getTotalText()).toBe('About 60 records from 2 objects');
      expect(screen.getByTestId('migration-scope-limit-hint').textContent).toContain('stops at the limit of 2,000 records');
      expect(getReadButton().disabled).toBe(false);
    });

    it('says next to the button that counting is not finished, without blocking', async () => {
      let finish: (count: number) => void = () => undefined;
      org.count.mockImplementation(() => new Promise<number>((resolve) => (finish = resolve)));
      await renderScope();
      expect(getReadButton().disabled).toBe(false);
      expect(getReadButton().parentElement?.textContent).toContain('Records are still being counted');
      await act(async () => finish(7));
      expect(getReadButton().parentElement?.textContent).not.toContain('still being counted');
    });

    it('says what is not counted when a count fails', async () => {
      returnAccounts(accountIds);
      org.count.mockImplementation(async (soql: string) => {
        if (soql.includes('FROM Contact')) {
          throw new Error('No access to Contact.');
        }
        return 10;
      });
      await renderScope({ initialRecipe: withContacts({ kind: 'root', limit: 10 }) });
      expect(getTotalText()).toBe('At least 10 records, 1 object not counted yet (Contact)');
      expect(screen.getByText('Some records could not be counted: No access to Contact.')).toBeTruthy();
      expect(getReadButton().disabled).toBe(false);
    });

    it('does not show a count that belongs to an earlier selection', async () => {
      let finishFirst: (count: number) => void = () => undefined;
      org.count.mockImplementationOnce(() => new Promise<number>((resolve) => (finishFirst = resolve)));
      await renderScope();
      expect(getTotalText()).toBe('Counting records…');
      fireEvent.change(screen.getByLabelText('Record limit'), { target: { value: '500' } });
      expect(getTotalText()).toBe('Counting records…');
      org.count.mockResolvedValue(300);
      await act(async () => finishFirst(7));
      expect(getTotalText()).toBe('Counting records…');
      await settle();
      expect(getTotalText()).toBe('300 records');
    });

    it('waits until typing stops, and does not count an unchanged object again', async () => {
      await renderScope({ initialRecipe: withContacts({ kind: 'root' }) });
      org.count.mockClear();
      const filter = screen.getAllByLabelText(/^Filter /)[0];
      fireEvent.change(filter, { target: { value: "LastName LIKE 'A%'" } });
      await act(async () => vi.advanceTimersByTimeAsync(300));
      fireEvent.change(filter, { target: { value: "LastName LIKE 'AB%'" } });
      await settle();
      expect(org.count.mock.calls).toEqual([[expect.stringMatching(/FROM Contact .*'AB%'/)]]);
    });
  });
});
