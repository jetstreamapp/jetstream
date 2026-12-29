import type { MigrationRecipe, ScopeNode } from '@jetstream/data-migration-engine';
import { checkLineage, checkMigration, normalizeRecipe } from '@jetstream/data-migration-engine';
import { describeGlobal, describeSObject } from '@jetstream/shared/data';
import type { SalesforceOrgUi } from '@jetstream/types';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MigrationScope } from '../MigrationScope';

vi.hoisted(() => {
  // The `@jetstream/ui` barrel reads `ResizeObserver` while it is being evaluated
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

/** Both orgs have these objects: an invoice requires an account, and a line requires an invoice */
const org = vi.hoisted(() => {
  const createDescribe = (name: string, label: string, lookups: [string, string][], children: [string, string, boolean][]) => ({
    name,
    label,
    createable: true,
    updateable: true,
    childRelationships: children.map(([childSObject, field, cascadeDelete]) => ({ childSObject, field, cascadeDelete })),
    fields: [
      { name: 'Id', label: 'Record ID', type: 'id' },
      { name: 'Name', label: 'Name', type: 'string', nameField: true, createable: true, updateable: true, nillable: true },
      ...lookups.map(([field, referenced]) => ({
        name: field,
        label: referenced,
        type: 'reference',
        referenceTo: [referenced],
        createable: true,
        nillable: false,
      })),
    ].map((field) => ({ referenceTo: [], picklistValues: [], filterable: true, ...field })),
  });
  const describes: Record<string, ReturnType<typeof createDescribe>> = {
    Account: createDescribe(
      'Account',
      'Account',
      [],
      [
        ['Contact', 'AccountId', false],
        ['Case', 'AccountId', false],
        ['Invoice__c', 'Account__c', true],
      ],
    ),
    Contact: createDescribe('Contact', 'Contact', [], []),
    Case: createDescribe('Case', 'Case', [], []),
    Invoice__c: createDescribe('Invoice__c', 'Invoice', [['Account__c', 'Account']], [['Line__c', 'Invoice__c', true]]),
    Line__c: createDescribe('Line__c', 'Invoice Line', [['Invoice__c', 'Invoice__c']], []),
  };
  /** Where the target differs */
  const targetDescribes: typeof describes = {};
  return {
    count: vi.fn(),
    queryPages: vi.fn(),
    createDescribe,
    describes,
    targetDescribes,
    objects: { source: Object.keys(describes), target: Object.keys(describes) },
  };
});

vi.mock('@jetstream/shared/data', () => ({
  clearCacheForOrg: vi.fn(),
  describeGlobal: vi.fn(),
  describeSObject: vi.fn(async (_org: unknown, name: string) => ({ data: org.describes[name] })),
}));
vi.mock('@jetstream/data-migration-engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/data-migration-engine')>()),
  checkLineage: vi.fn(),
  checkMigration: vi.fn(),
}));
vi.mock('@jetstream/ui-core', () => ({
  ConfirmPageChange: () => null,
  isValidWhereClause: (where: string) => !where.includes('??'),
  OrgsCombobox: ({ label, orgs, onSelected }: { label: string; orgs: SalesforceOrgUi[]; onSelected: (org: SalesforceOrgUi) => void }) =>
    orgs.map((org) => (
      <button key={org.uniqueId} onClick={() => onSelected(org)}>
        {label}: {org.label}
      </button>
    )),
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
    constructor(public org: SalesforceOrgUi) {}
    describe = async (name: string) => (this.org.uniqueId !== 'source' && org.targetDescribes[name]) || org.describes[name];
    count = org.count;
    queryPages = org.queryPages;
  },
}));
vi.mock('../data/migration-registry', () => ({
  countIdMapByObject: vi.fn().mockResolvedValue({}),
  getStorageEstimate: vi.fn().mockResolvedValue({ usedBytes: null, quotaBytes: null }),
}));

const source = { uniqueId: 'source', organizationId: '00D1', label: 'Production' } as SalesforceOrgUi;
const target = { uniqueId: 'target', organizationId: '00D2', label: 'UAT', orgIsSandbox: true } as SalesforceOrgUi;

const other = { uniqueId: 'other', organizationId: '00D3', label: 'Other', orgIsSandbox: true } as SalesforceOrgUi;

/** What an org says about its objects */
const listObjects = (uniqueId: string) =>
  ({
    data: {
      sobjects: org.objects[uniqueId === 'source' ? 'source' : 'target'].map((name) => ({
        name,
        label: org.describes[name].label,
        queryable: true,
        createable: true,
      })),
    },
  }) as unknown as Awaited<ReturnType<typeof describeGlobal>>;

const COUNTS: Record<string, number> = { Account: 10, Contact: 300, Case: 40, Invoice__c: 50, Line__c: 200 };

function createRecipe(sobject: string, via: Partial<Extract<ScopeNode['via'], { kind: 'root' }>> = {}): MigrationRecipe {
  return normalizeRecipe({
    id: 'recipe',
    name: 'Test',
    roots: [{ id: 'root', sobject, via: { kind: 'root', ...via }, children: [] }],
    setup: { action: 'create' },
  });
}

async function renderScope(initialRecipe: MigrationRecipe | null, props: Partial<ComponentProps<typeof MigrationScope>> = {}) {
  const onStart = vi.fn().mockResolvedValue(undefined);
  const onCancel = vi.fn();
  render(
    <MemoryRouter>
      <MigrationScope
        orgs={[source, target]}
        initialSourceOrg={source}
        initialTargetOrg={target}
        initialRecipe={initialRecipe}
        isEditing={false}
        headerActions={document.body.appendChild(document.createElement('div'))}
        headerStatus={null}
        canWrite
        maxRecords={2000}
        upgradeMaxRecords={null}
        onCancel={onCancel}
        onStart={onStart}
        {...props}
      />
    </MemoryRouter>,
  );
  await settle();
  // Required parents are only known once the fields are
  await settle();
  return { onStart, onCancel };
}

/** A new migration, in which required parents are selected for the user. A recipe is opened as it is. */
async function renderNew(sobject: string, props: Partial<ComponentProps<typeof MigrationScope>> = {}, action = /^Create new copies/) {
  const { roots } = createRecipe(sobject);
  const querySelection = { sourceOrgUniqueId: 'source', sobject, recordCount: 1, roots, notCarriedOver: [], includesDeleted: false };
  const result = await renderScope(null, { querySelection, ...props });
  fireEvent.click(screen.getByLabelText(action));
  await settle();
  return result;
}

/** Lets counting and checking start and finish */
async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
}

const getReadButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Read records' });
const getSuggestion = (name: string) => screen.getByRole<HTMLInputElement>('checkbox', { name });
const getRow = (name: string) => getSuggestion(name).closest('li')?.textContent;
const getTotal = () => screen.getByTestId('migration-scope-total').textContent;

async function start(onStart: ReturnType<typeof vi.fn>): Promise<MigrationRecipe> {
  await act(async () => fireEvent.click(getReadButton()));
  return onStart.mock.calls[0][0];
}

async function toggle(name: string) {
  fireEvent.click(getSuggestion(name));
  await settle();
}

describe('suggested related records', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(describeGlobal).mockImplementation(async ({ uniqueId }) => listObjects(uniqueId));
    vi.mocked(checkLineage).mockResolvedValue({ relation: 'notProven', sourceIsSandbox: false, targetIsSandbox: true });
    vi.mocked(checkMigration).mockResolvedValue({ problems: [], issues: [] } as unknown as Awaited<ReturnType<typeof checkMigration>>);
    org.count.mockImplementation(async (soql: string) => COUNTS[/FROM (\w+)/.exec(soql)?.[1] ?? '']);
    // The parent of a parent is found through Ids
    org.queryPages.mockImplementation(async (_soql: string, onPage: (records: Record<string, string>[]) => Promise<void>) =>
      onPage([{ Id: 'a00000000000001AAA', Account__c: '001000000000001AAA' }]),
    );
    org.objects.target = Object.keys(org.describes);
    Object.keys(org.targetDescribes).forEach((name) => delete org.targetDescribes[name]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('offers common children with a count and the new total, and adds none of them itself', async () => {
    const { onStart } = await renderScope(createRecipe('Account'));
    const suggestions = within(screen.getByTestId('migration-scope-suggestions'));
    expect(suggestions.getAllByRole<HTMLInputElement>('checkbox').map(({ checked }) => checked)).toEqual([false, false, false]);
    expect(getRow('Contact')).toContain('Adds 300 records, 310 in total');
    expect(getTotal()).toBe('10 of 2,000 records');
    await toggle('Contact');
    expect(getTotal()).toBe('310 of 2,000 records from 2 objects');
    expect(getRow('Contact')).toContain('300 records');
    expect(getRow('Case')).toContain('Adds 40 records, 350 in total');
    expect((await start(onStart)).roots[0].children).toEqual([
      { id: 'root>child:Contact.AccountId', sobject: 'Contact', via: { kind: 'child', field: 'AccountId' }, children: [] },
    ]);
  });

  it('selects required parents, and theirs, where they can be seen and counted', async () => {
    const { onStart } = await renderNew('Line__c');
    expect(getSuggestion('Invoice, required').checked).toBe(true);
    expect(getSuggestion('Account, required').checked).toBe(true);
    expect(screen.getByTestId('migration-scope-node-Invoice__c')).toBeTruthy();
    expect(getTotal()).toBe('260 of 2,000 records from 3 objects');
    const [{ children }] = (await start(onStart)).roots;
    expect(children).toMatchObject([
      { sobject: 'Invoice__c', via: { kind: 'parent' }, children: [{ sobject: 'Account', via: { kind: 'parent' } }] },
    ]);
  });

  it('counts the ticked parents towards the limit of the plan', async () => {
    await renderNew('Line__c', { maxRecords: 255 });
    expect(getReadButton().disabled).toBe(true);
    expect(getReadButton().title).toBe('More than 255 records selected');
    await toggle('Account, required');
    expect(getReadButton().disabled).toBe(false);
    expect(getRow('Account, required')).toContain('Adds 10 records, 260 in total, over the limit of 255');
  });

  it('says what happens without a required parent, and never selects it again by itself', async () => {
    const { onStart } = await renderNew('Invoice__c');
    await toggle('Account, required');
    expect(getRow('Account, required')).toContain(
      'Existing Account records in UAT are used instead, and Invoice records without a match fail',
    );
    expect(getRow('Account, required')).toContain('Adds 10 records, 60 in total');
    fireEvent.change(screen.getByLabelText('Record limit'), { target: { value: '5' } });
    await settle();
    expect(getSuggestion('Account, required').checked).toBe(false);
    const recipe = await start(onStart);
    expect(recipe.roots[0].children).toEqual([]);
    expect(recipe.setup?.declinedParents).toEqual(['root>parent:Account.Account__c']);
    cleanup();
    await renderScope(recipe, { isEditing: true });
    expect(getSuggestion('Account, required').checked).toBe(false);
    await toggle('Account, required');
    expect(getSuggestion('Account, required').checked).toBe(true);
  });

  it('treats the remove button of a required parent the same', async () => {
    await renderNew('Invoice__c');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Account' }));
    await settle();
    expect(getSuggestion('Account, required').checked).toBe(false);
    expect(screen.queryByTestId('migration-scope-node-Account')).toBeNull();
  });

  it('keeps a required parent that something was added to', async () => {
    const { onStart } = await renderNew('Invoice__c');
    fireEvent.click(within(screen.getByTestId('migration-scope-node-Account')).getByRole('button', { name: /^Add objects related/ }));
    fireEvent.click(screen.getByLabelText(/^Add child object of Account/));
    fireEvent.click(screen.getByRole('option', { name: /^Contact/ }));
    await settle();
    expect((await start(onStart)).roots[0].children).toMatchObject([{ sobject: 'Account', children: [{ sobject: 'Contact' }] }]);
  });

  it('leaves out objects the target does not have', async () => {
    org.objects.target = ['Account', 'Contact', 'Invoice__c'];
    await renderScope(createRecipe('Account'));
    expect(screen.queryByRole('checkbox', { name: 'Case' })).toBeNull();
    expect(getSuggestion('Contact')).toBeTruthy();
  });

  it('says when a count is not known, without blocking', async () => {
    org.count.mockImplementation(async (soql: string) => {
      if (soql.includes('FROM Contact')) {
        throw new Error('Query timeout');
      }
      return 10;
    });
    org.queryPages.mockRejectedValue(new Error('Query timeout'));
    await renderScope(createRecipe('Account'));
    expect(getRow('Contact')).toContain('Counted when read');
    expect(getRow('Case')).toContain('Adds 10 records');
    expect(getReadButton().disabled).toBe(false);
  });

  it('counts for the records that are selected now, and asks nothing for a selection that cannot be read', async () => {
    let finishStale: (count: number) => void = () => undefined;
    org.count.mockImplementation((soql: string) =>
      soql.includes('FROM Contact')
        ? new Promise<number>((resolve) => (finishStale = resolve))
        : Promise.resolve(COUNTS[/FROM (\w+)/.exec(soql)?.[1] ?? '']),
    );
    await renderScope(createRecipe('Account'));
    expect(getRow('Contact')).toContain('Counting…');
    expect(getReadButton().disabled).toBe(false);
    org.count.mockClear();
    org.count.mockImplementation(async () => 7);
    fireEvent.change(screen.getByLabelText('Filter', { selector: 'input:not([type=radio])' }), { target: { value: "Name = 'Acme'" } });
    await act(async () => finishStale(999));
    expect(getRow('Contact')).toContain('Counting…');
    await settle();
    expect(getRow('Contact')).toContain('Adds 7 records, 14 in total');
    expect(org.count.mock.calls.every(([soql]) => soql.includes("Name = 'Acme'"))).toBe(true);
    org.count.mockClear();
    fireEvent.change(screen.getByLabelText('Filter', { selector: 'input:not([type=radio])' }), { target: { value: '??' } });
    await settle();
    expect(getRow('Contact')).toContain('Not counted');
    expect(org.count).not.toHaveBeenCalled();
  });

  it('does not count the other suggestions again when one is selected', async () => {
    await renderScope(createRecipe('Account'));
    // The selection and each of the three suggestions
    expect(org.count).toHaveBeenCalledTimes(4);
    org.count.mockClear();
    await toggle('Contact');
    expect(org.count).not.toHaveBeenCalled();
  });

  it('opens a recipe as it was saved, offers what it lacks, and does not ask to discard changes nobody made', async () => {
    const { onCancel } = await renderScope(createRecipe('Invoice__c'));
    expect(getSuggestion('Account, required').checked).toBe(false);
    expect(getRow('Account, required')).toContain('Required, but not selected.');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'All migrations' })));
    expect(onCancel).toHaveBeenCalled();
  });

  it('says that copies of required parents are inserted, and offers to use the existing ones', async () => {
    const { onStart } = await renderNew('Invoice__c');
    expect(getRow('Account, required')).toContain('New copies are inserted, also of the ones UAT already has. Untick to use those.');
    fireEvent.click(screen.getByLabelText('Action for Account'));
    fireEvent.click(screen.getByRole('option', { name: /^Insert missing/ }));
    await settle();
    // Nothing identifies the accounts, so the user is asked, and the choice stays
    expect(getReadButton().title).toBe('Choose how Account records are matched');
    expect(getRow('Account, required')).toContain('Choose what existing records are matched on');
    fireEvent.click(screen.getByLabelText(/Match Account on/));
    fireEvent.click(screen.getByRole('option', { name: /^Name/ }));
    await settle();
    expect(getRow('Account, required')).toContain(
      'Matched on Name, then previously migrated records. Existing records are not changed, missing ones are inserted.',
    );
    expect((await start(onStart)).objects.Account).toMatchObject({ writeMode: 'insertIfAbsent' });
  });

  it('does not overwrite required parents in a refresh by default, also after the recipe is opened again', async () => {
    vi.mocked(checkLineage).mockResolvedValue({ relation: 'sandboxOfSource', sourceIsSandbox: false, targetIsSandbox: true });
    const { onStart } = await renderNew('Invoice__c', {}, /^Refresh records/);
    expect(getRow('Account, required')).toContain('Existing records are not changed');
    const recipe = await start(onStart);
    expect([recipe.objects.Invoice__c.writeMode, recipe.objects.Account.writeMode]).toEqual(['upsert', 'insertIfAbsent']);
    cleanup();
    await renderScope(recipe);
    fireEvent.click(screen.getByLabelText('Action for Account'));
    fireEvent.click(screen.getByRole('option', { name: /^Upsert/ }));
    expect(getRow('Account, required')).toContain('and updated, missing ones are inserted');
  });

  it('names the required parents that come with a suggestion', async () => {
    await renderNew('Line__c');
    await toggle('Invoice, required');
    expect(getRow('Invoice, required')).toContain('Adds 50 records plus the required Account, at least 250 in total');
    await toggle('Invoice, required');
    expect(getTotal()).toBe('260 of 2,000 records from 3 objects');
  });

  it('shows the limit while a count hangs', async () => {
    org.count.mockImplementation(() => new Promise<number>(() => undefined));
    await renderScope(createRecipe('Account'));
    expect(getTotal()).toBe('Counting records… The limit is 2,000 records.');
  });

  it('does not show the count of all children for a node with a filter of its own', async () => {
    await renderScope(createRecipe('Account'));
    await toggle('Contact');
    org.count.mockImplementation(() => new Promise<number>(() => undefined));
    fireEvent.change(screen.getByLabelText('Filter Contact'), { target: { value: "LastName = 'A'" } });
    expect(getRow('Contact')).not.toContain('300');
    await settle();
    expect(getRow('Contact')).toContain('Counting…');
  });

  it('restores the filter and the nested objects of a suggestion that is selected again', async () => {
    const { onStart } = await renderScope(createRecipe('Account'));
    await toggle('Contact');
    fireEvent.change(screen.getByLabelText('Filter Contact'), { target: { value: "LastName = 'A'" } });
    await toggle('Contact');
    expect(screen.queryByLabelText('Filter Contact')).toBeNull();
    await toggle('Contact');
    expect((await start(onStart)).roots[0].children[0].via).toEqual({ kind: 'child', field: 'AccountId', where: "LastName = 'A'" });
  });

  it('counts a suggestion again on request after it failed', async () => {
    org.count.mockImplementation(async (soql: string) => {
      if (soql.includes('FROM Contact')) {
        throw new Error('Query timeout');
      }
      return 10;
    });
    org.queryPages.mockRejectedValue(new Error('Query timeout'));
    await renderScope(createRecipe('Account'));
    org.count.mockImplementation(async () => 10);
    fireEvent.click(screen.getByRole('button', { name: 'Count Contact again' }));
    await settle();
    expect(getRow('Contact')).toContain('Adds 10 records, 20 in total');
    expect(screen.queryByRole('button', { name: 'Count Contact again' })).toBeNull();
  });

  it('marks a suggestion whose object is also selected elsewhere', async () => {
    const recipe = createRecipe('Account');
    recipe.roots.push({ id: 'root-2', sobject: 'Contact', via: { kind: 'root' }, children: [] });
    await renderScope(recipe);
    expect(getRow('Contact')).toContain('Also selected elsewhere');
    expect(getRow('Contact')).toContain('Adds up to 300 records, up to 610 in total');
  });

  it('names a required parent that cannot be copied', async () => {
    org.objects.target = ['Invoice__c', 'Line__c'];
    await renderNew('Invoice__c');
    const note = screen.getByTestId('migration-parent-notes').textContent;
    expect(note).toContain('Account__c');
    expect(note).toContain('Account does not exist in the target org');
    expect(note).toContain('Existing records in UAT are used');
  });

  it('does not go on by itself when the required parents could not be determined', async () => {
    vi.mocked(describeGlobal).mockImplementation(async ({ uniqueId }) => {
      if (uniqueId === 'target') {
        throw new Error('Session expired');
      }
      return listObjects(uniqueId);
    });
    await renderNew('Invoice__c');
    const problem = within(screen.getByTestId('migration-parents-unknown'));
    expect(screen.getByTestId('migration-parents-unknown').textContent).toContain('Session expired');
    expect(getReadButton().title).toBe('The required parents could not be determined');
    fireEvent.click(problem.getByRole('checkbox', { name: 'Continue without them' }));
    expect(getReadButton().disabled).toBe(false);
    vi.mocked(describeGlobal).mockImplementation(async ({ uniqueId }) => listObjects(uniqueId));
    fireEvent.click(problem.getByRole('button', { name: 'Try again' }));
    await settle();
    await settle();
    expect(screen.queryByTestId('migration-parents-unknown')).toBeNull();
    expect(getSuggestion('Account, required').checked).toBe(true);
  });

  it('reads the fields of an object again when that failed', async () => {
    vi.mocked(describeSObject).mockRejectedValueOnce(new Error('Request timeout'));
    await renderNew('Invoice__c');
    expect(getReadButton().title).toBe('The required parents could not be determined');
    fireEvent.click(within(screen.getByTestId('migration-parents-unknown')).getByRole('button', { name: 'Try again' }));
    await settle();
    await settle();
    expect(getSuggestion('Account, required').checked).toBe(true);
    expect(getReadButton().disabled).toBe(false);
  });

  describe('the action of a required parent', () => {
    /** Only UAT is a sandbox of the source, so only there records have the same Id */
    const mockLineage = () =>
      vi.mocked(checkLineage).mockImplementation(async (_source, client) => ({
        relation: (client as unknown as { org: SalesforceOrgUi }).org.uniqueId === 'target' ? 'sandboxOfSource' : 'notProven',
        sourceIsSandbox: false,
        targetIsSandbox: true,
      }));
    const chooseInsertMissing = async () => {
      fireEvent.click(screen.getByLabelText('Action for Account'));
      fireEvent.click(screen.getByRole('option', { name: /^Insert missing/ }));
      await settle();
    };
    const SAME_ID = [{ kind: 'sameId' }, { kind: 'previousRun' }];

    it.each([
      ['update', 'Update'],
      ['useExisting', 'Link to existing'],
    ] as const)('shows the action %s of a recipe', async (writeMode, name) => {
      const recipe = createRecipe('Invoice__c');
      recipe.roots[0].children = [{ id: 'account', sobject: 'Account', via: { kind: 'parent', field: 'Account__c' }, children: [] }];
      recipe.objects.Account = { writeMode, matchKeys: [{ kind: 'fields', fields: ['Name'] }] };
      await renderScope(recipe);
      expect(screen.getByLabelText<HTMLInputElement>('Action for Account').value).toContain(name);
      await chooseInsertMissing();
      fireEvent.click(screen.getByLabelText('Action for Account'));
      expect(screen.queryByRole('option', { name: new RegExp(`^${name}`) })).toBeNull();
    });

    it('is matched anew when another target is selected', async () => {
      mockLineage();
      const { onStart } = await renderNew('Invoice__c', { orgs: [source, target, other] });
      await chooseInsertMissing();
      expect(getRow('Account, required')).toContain('Matched on the same record Id');
      fireEvent.click(screen.getByRole('button', { name: 'Target org: Other' }));
      await settle();
      await settle();
      expect(getReadButton().title).toBe('Choose how Account records are matched');
      fireEvent.click(screen.getByRole('button', { name: 'Target org: UAT' }));
      await settle();
      await settle();
      expect((await start(onStart)).objects.Account).toEqual({ writeMode: 'insertIfAbsent', matchKeys: SAME_ID });
    });

    it('is matched anew when its recipe is opened for another target', async () => {
      mockLineage();
      const { onStart } = await renderNew('Invoice__c');
      await chooseInsertMissing();
      const recipe = await start(onStart);
      // A step after this one can store the record Id as the choice of the user
      const { filledInKeys: _filledInKeys, ...setup } = recipe.setup ?? {};
      for (const initialRecipe of [recipe, { ...recipe, setup }]) {
        cleanup();
        await renderScope(initialRecipe, { orgs: [source, target, other], initialTargetOrg: null });
        fireEvent.click(screen.getByRole('button', { name: 'Target org: Other' }));
        await settle();
        await settle();
        expect(getReadButton().title).toBe('Choose how Account records are matched');
      }
    });

    it('does not become an update when the objects of the target cannot be loaded', async () => {
      vi.mocked(checkLineage).mockResolvedValue({ relation: 'sandboxOfSource', sourceIsSandbox: false, targetIsSandbox: true });
      const first = await renderNew('Invoice__c', {}, /^Refresh records/);
      const recipe = await start(first.onStart);
      cleanup();
      vi.mocked(describeGlobal).mockImplementation(async ({ uniqueId }) => {
        if (uniqueId === 'target') {
          throw new Error('Session expired');
        }
        return listObjects(uniqueId);
      });
      const { onStart } = await renderScope({ ...recipe, setup: { ...recipe.setup, requiredParents: undefined } });
      fireEvent.click(screen.getByRole('checkbox', { name: 'Continue without them' }));
      const { objects } = await start(onStart);
      expect([objects.Invoice__c.writeMode, objects.Account.writeMode]).toEqual(['upsert', 'insertIfAbsent']);
    });
  });

  it('names the parents that only the target requires', async () => {
    org.targetDescribes.Contact = org.createDescribe('Contact', 'Contact', [['Case__c', 'Case']], []);
    org.describes.Contact.fields.push({ ...org.targetDescribes.Contact.fields[2], nillable: true } as never);
    try {
      await renderScope(createRecipe('Account'));
      expect(getRow('Contact')).toContain('Adds 300 records plus the required Case, at least 310 in total');
    } finally {
      org.describes.Contact.fields.pop();
    }
  });

  it('says what is added with everything that is restored', async () => {
    await renderScope(createRecipe('Account'));
    await toggle('Invoice');
    fireEvent.change(screen.getByLabelText('Filter Invoice'), { target: { value: "Name = 'A'" } });
    const invoice = within(screen.getByTestId('migration-scope-node-Invoice__c'));
    fireEvent.click(invoice.getByRole('button', { name: /^Add objects related/ }));
    fireEvent.click(screen.getByLabelText(/^Add child object of Invoice/));
    fireEvent.click(screen.getByRole('option', { name: /Line/ }));
    await settle();
    org.count.mockImplementation(async (soql: string) => (soql.includes("Name = 'A'") ? 5 : 50));
    await toggle('Invoice');
    expect(getRow('Invoice')).toContain('Adds 50 records plus the related Invoice Line, at least');
  });

  it('keeps a required parent on one card when it is removed from another', async () => {
    const recipe = createRecipe('Invoice__c');
    const roots = [...recipe.roots, { ...recipe.roots[0], id: 'root-2', via: { kind: 'root' as const, where: "Name = 'B'" } }];
    const querySelection = {
      sourceOrgUniqueId: 'source',
      sobject: 'Invoice__c',
      recordCount: 1,
      roots,
      notCarriedOver: [],
      includesDeleted: false,
    };
    await renderScope(null, { querySelection });
    const getChecked = () => screen.getAllByRole<HTMLInputElement>('checkbox', { name: 'Account, required' }).map(({ checked }) => checked);
    expect(getChecked()).toEqual([true, true]);
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Account, required' })[0]);
    await settle();
    expect(getChecked()).toEqual([false, true]);
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Account, required' })[0]);
    await settle();
    expect(getChecked()).toEqual([true, true]);
  });
});
