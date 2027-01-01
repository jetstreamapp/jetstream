import type { CandidateComparison, ComparedField, LedgerRecord } from '@jetstream/data-migration-engine';
import { normalizeRecipe } from '@jetstream/data-migration-engine';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MigrationMatchModal } from '../MigrationMatchModal';
import type { MigrationRunHandle } from '../useMigrationRun';

vi.mock('@jetstream/ui/app-state', () => ({}));
vi.mock('../MigrationGrid', () => ({
  MigrationGrid: ({ columns, rows }: { columns: { key: string; label: string }[]; rows: Record<string, string>[] }) => (
    <div>
      Grid
      {rows.map((row) => (
        <p key={row._key}>{columns.map(({ key, label }) => `${label}: ${row[key]}`).join(' | ')}</p>
      ))}
    </div>
  ),
}));

const getId = (i: number) => `001${String(i).padStart(12, '0')}AAA`;
const [FIRST, SECOND] = [getId(1), getId(2)];

const buildField = (
  name: string,
  source: string | null,
  values: (string | null)[],
  changes: Partial<ComparedField> = {},
): ComparedField => ({
  name,
  label: name,
  type: 'string',
  isMatchKey: false,
  isDifferent: new Set(values).size > 1,
  source: { value: source },
  candidates: Object.fromEntries(values.map((value, i) => [getId(i + 1), { value, isSameAsSource: !!value && value === source }])),
  ...changes,
});

function renderModal(
  { row = {}, compare }: { row?: Partial<LedgerRecord>; compare: (sourceId: string) => Promise<Omit<CandidateComparison, 'sourceName'>> },
  candidateIds = [FIRST, SECOND],
) {
  const compareCandidates = vi.fn(async (sourceId: string, _targetIds: string[], _options?: unknown) => ({
    sourceName: 'Acme',
    ...(await compare(sourceId)),
  }));
  const onMatch = vi.fn(async () => true);
  const recipe = normalizeRecipe({
    id: 'recipe',
    name: 'Recipe',
    roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [] }],
    objects: { Account: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] } },
  });
  const migration = {
    controller: { recipe, plan: { objects: {} }, compareCandidates },
    targetOrg: { uniqueId: 'target' },
    sourceOrg: null,
    busy: null,
    error: null,
  } as unknown as MigrationRunHandle;
  const record = {
    sourceId: 'source-1',
    sobject: 'Account',
    name: 'Acme',
    state: 'needsDecision',
    action: 'none',
    candidateTargetIds: candidateIds,
    ...row,
  } as LedgerRecord;
  const getElement = (changes: Partial<LedgerRecord> = {}) => (
    <MigrationMatchModal migration={migration} rows={[{ ...record, ...changes }]} onClose={vi.fn()} onMatch={onMatch} />
  );
  const { rerender } = render(getElement());
  /** The records were read again while the dialog is open */
  const change = (changes: Partial<LedgerRecord>) => rerender(getElement(changes));
  /** Several records are selected instead of one */
  const showRows = (rows: Partial<LedgerRecord>[]) =>
    rerender(
      <MigrationMatchModal
        migration={migration}
        rows={rows.map((changes, i) => ({ ...record, sourceId: `source-${i}`, ...changes }))}
        onClose={vi.fn()}
        onMatch={onMatch}
      />,
    );
  return { compareCandidates, onMatch, change, showRows };
}

const getRow = (name: string | RegExp) => screen.getByRole('rowheader', { name }).closest('tr') as HTMLElement;
const getButton = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

describe('MigrationMatchModal', () => {
  afterEach(cleanup);

  it('shows the source record next to its candidates and marks the same values', async () => {
    const fields = [
      buildField('Phone', '555', ['555', '777']),
      buildField('Name', 'Acme', ['Acme', 'Acme'], { isMatchKey: true }),
      buildField('Email', null, ['a@example.com', null], { hiddenReason: 'masked' }),
    ];
    const { onMatch } = renderModal({ compare: async () => ({ fields, missingIds: [], names: { [FIRST]: 'Acme QA' } }) });
    await screen.findByRole('rowheader', { name: 'Phone' });
    const [source, first, second] = within(getRow('Phone')).getAllByRole('cell');
    expect([source.textContent, first.textContent?.includes('555'), second.textContent?.trim()]).toEqual(['555', true, '777']);
    expect(within(first).getByRole('img', { name: 'Same as source' })).toBeTruthy();
    expect(within(second).queryByRole('img')).toBeNull();
    expect(within(getRow('Email')).getByText('Masked')).toBeTruthy();
    expect(screen.getByText(/Masked and excluded values of the source record are not shown/)).toBeTruthy();
    expect(getButton('Update').disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: new RegExp(SECOND) }));
    fireEvent.click(getButton('Update'));
    await waitFor(() => expect(onMatch).toHaveBeenCalledWith('target', [SECOND]));
  });

  it('shows a readable number of fields until all are asked for, and cuts long values', async () => {
    const text = 'long '.repeat(100);
    const fields = [
      buildField('Notes', text, [text, null]),
      ...Array.from({ length: 30 }, (_, i) => buildField(`Field${i}`, 'a', ['b', 'c'])),
    ];
    renderModal({ compare: async () => ({ fields, missingIds: [], names: {} }) });
    fireEvent.click(await screen.findByRole('button', { name: 'Show all 31 fields' }));
    expect(screen.getAllByRole('rowheader')).toHaveLength(31);
    expect(getRow('Notes').textContent).not.toContain(text.trim());
    fireEvent.click(within(getRow('Notes')).getAllByRole('button', { name: 'Show more of Notes' })[0]);
    expect(getRow('Notes').textContent).toContain(text.trim());
  });

  it('cannot use a candidate that is gone, also when it is the only one', async () => {
    renderModal({ compare: async () => ({ fields: [], missingIds: [FIRST], names: {} }) }, [FIRST]);
    expect(await screen.findByText('Deleted, or you do not have access to it')).toBeTruthy();
    const radio = screen.getByRole<HTMLInputElement>('radio');
    expect([radio.disabled, radio.checked]).toEqual([true, false]);
    expect(getButton('Link only').disabled).toBe(true);
  });

  it('lists all 20 candidates while they are read, and after that failed', async () => {
    let fail = true;
    const ids = Array.from({ length: 20 }, (_, i) => getId(i + 1));
    const compare = async () => {
      if (fail) {
        throw new Error('Session expired');
      }
      return { fields: [], missingIds: [], names: {} };
    };
    const { compareCandidates } = renderModal({ compare }, ids);
    expect(screen.getByRole('table').getAttribute('aria-busy')).toBe('true');
    expect(screen.getAllByRole('radio')).toHaveLength(20);
    expect(await screen.findByText(/Session expired/)).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: SECOND }));
    expect(getButton('Update').disabled).toBe(false);
    fail = false;
    fireEvent.click(getButton('Try again'));
    expect(await screen.findByText(/No more than 20 possible matches/)).toBeTruthy();
    expect(compareCandidates).toHaveBeenCalledTimes(2);
  });

  it('keeps the warning that undo deletes a lost insert that is confirmed', async () => {
    const row: Partial<LedgerRecord> = { state: 'unknown', action: 'insert', insertedCandidateIds: [FIRST] };
    const { onMatch } = renderModal({ row, compare: async () => ({ fields: [], missingIds: [], names: {} }) }, [FIRST]);
    expect(await screen.findByText(/Undo will delete it/)).toBeTruthy();
    fireEvent.click(getButton('Confirm'));
    await waitFor(() => expect(onMatch).toHaveBeenCalledWith('confirm', [FIRST]));
  });

  it('does not use a choice that is no longer listed, and says that the matches changed', async () => {
    const { change, onMatch } = renderModal({ compare: async () => ({ fields: [], missingIds: [], names: {} }) });
    fireEvent.click(screen.getByRole('radio', { name: FIRST }));
    expect(getButton('Update').disabled).toBe(false);
    change({ candidateTargetIds: [SECOND, getId(3)] });
    expect(getButton('Update').disabled).toBe(true);
    expect(screen.getByText(/possible matches changed/)).toBeTruthy();
    // The one that was chosen comes back, but the user has not seen it among these
    change({ candidateTargetIds: [FIRST, getId(3)] });
    expect(getButton('Update').disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: getId(3) }));
    expect(screen.queryByText(/possible matches changed/)).toBeNull();
    fireEvent.click(getButton('Update'));
    await waitFor(() => expect(onMatch).toHaveBeenCalledWith('target', [getId(3)]));
  });

  it('never shows the values of one record under another one, and drops an Id typed for it', async () => {
    const compare = async (sourceId: string) => {
      if (sourceId !== 'source-1') {
        return new Promise<never>(() => undefined);
      }
      return { fields: [buildField('Phone', '555', ['555', '777'])], missingIds: [], names: {} };
    };
    const { change } = renderModal({ compare });
    await screen.findByRole('rowheader', { name: 'Phone' });
    fireEvent.change(screen.getByLabelText('Or enter a record Id from the target org'), { target: { value: FIRST } });
    expect(getButton('Update').disabled).toBe(false);
    change({ sourceId: 'source-2' });
    expect(screen.queryByRole('rowheader', { name: 'Phone' })).toBeNull();
    expect(getButton('Update').disabled).toBe(true);
    expect(screen.getByRole('table').getAttribute('aria-busy')).toBe('true');
  });

  it('shows the Id for the name of the source record until it is known that the name may be shown', async () => {
    const result = { sourceName: 'source-1', fields: [], missingIds: [], names: {} };
    renderModal({ row: { name: 'Secret' }, compare: async () => result });
    expect(screen.queryByText(/Secret/)).toBeNull();
    await screen.findByText(/A check mark shows/);
    expect(screen.queryByText(/Secret/)).toBeNull();
    expect(screen.getAllByText('source-1').length).toBeGreaterThan(1);
  });

  it('says what will be written when that is not the source value', async () => {
    const field = buildField('Industry', 'Energy', ['Retail', 'Energy'], { written: { value: 'Retail' } });
    field.candidates[FIRST].isSameAsSource = true;
    field.candidates[SECOND].isSameAsSource = false;
    renderModal({ compare: async () => ({ fields: [field], missingIds: [], names: {} }) });
    await screen.findByRole('rowheader', { name: 'Industry' });
    expect(within(getRow('Industry')).getByText('Written as Retail')).toBeTruthy();
    expect(within(getRow('Industry')).getAllByRole('img')).toHaveLength(1);
    expect(within(getRow('Industry')).getByRole('img', { name: 'Same as what will be written' })).toBeTruthy();
  });

  it('asks for the names behind all lookups only once all fields are shown, and keeps what is shown until then', async () => {
    const fields = Array.from({ length: 13 }, (_, i) => buildField(`Field${i}`, 'a', ['b', 'c'], { type: 'reference' }));
    const { compareCandidates } = renderModal({ compare: async () => ({ fields, missingIds: [], names: {} }) });
    fireEvent.click(await screen.findByRole('button', { name: 'Show all 13 fields' }));
    expect(screen.getAllByRole('rowheader')).toHaveLength(13);
    await waitFor(() => expect(compareCandidates).toHaveBeenCalledTimes(2));
    expect(compareCandidates.mock.calls.map(([, , options]) => options)).toMatchObject([
      { namesAllLookups: false },
      { namesAllLookups: true },
    ]);
  });

  it('says why the record has to be matched by the user', async () => {
    const message = 'The record found by Name is not the one an earlier migration wrote. Choose which one to use.';
    renderModal({
      row: { error: { code: 'HISTORY_CONFLICT', message } },
      compare: async () => ({ fields: [], missingIds: [], names: {} }),
    });
    expect(screen.getByText(message)).toBeTruthy();
    await screen.findByText(/A check mark shows/);
  });

  describe('a name and an earlier migration that disagree', () => {
    const conflict: Partial<LedgerRecord> = {
      error: { code: 'HISTORY_CONFLICT', message: 'Choose which one to use.' },
      candidateOrigins: {
        [FIRST]: { isFromHistory: false, matchedBy: 'Name' },
        [SECOND]: { isFromHistory: true, matchedBy: 'Previous migration' },
      },
    };
    const compare = async () => ({ fields: [], missingIds: [], names: { [FIRST]: 'Acme', [SECOND]: 'Old' } });

    it('says at the top of each column where the record comes from', async () => {
      const { change } = renderModal({ row: conflict, compare });
      const getHead = async (name: string) => (await screen.findByRole('radio', { name })).closest('th')?.textContent;
      expect(await getHead(`Acme ${FIRST}`)).toContain('Found by Name');
      expect(await getHead(`Old ${SECOND}`)).toContain('Written by an earlier migration');
      // What is left of an earlier conflict says nothing about another question
      change({ error: { code: 'NEEDS_DECISION', message: 'Several match' } });
      expect(screen.queryByText('Found by Name')).toBeNull();
    });

    it('says when the record belongs to another source record', async () => {
      const candidateOrigins = { [FIRST]: { isFromHistory: false, isWrittenForOther: true, matchedBy: 'Name' } };
      renderModal({ row: { ...conflict, candidateOrigins }, compare });
      const head = (await screen.findByRole('radio', { name: `Acme ${FIRST}` })).closest('th');
      expect(head?.textContent).toContain('Found by Name, written by an earlier migration for another record');
    });

    it('says so for several records too, and only then', () => {
      const { showRows } = renderModal({ row: conflict, compare });
      const only = { candidateTargetIds: [FIRST] };
      showRows([only, { ...only, error: undefined }]);
      expect(screen.getAllByText(/Origin:/).map(({ textContent }) => textContent)).toEqual([
        expect.stringContaining('Origin: Found by Name'),
        expect.stringMatching(/Origin: +\|/),
      ]);
      showRows([
        { ...only, error: undefined },
        { ...only, error: undefined },
      ]);
      expect(screen.queryByText(/Origin:/)).toBeNull();
    });
  });
});
