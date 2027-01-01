import type { UndoPlan } from '@jetstream/data-migration-engine';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MigrationUndoModal } from '../MigrationUndoModal';

const EMPTY: UndoPlan = {
  deletes: 0,
  restores: 0,
  editedSince: 0,
  restoresEditedSince: 0,
  writtenLater: { count: 0, migrations: [] },
  heldBack: 0,
  heldBackWithOverwrite: 0,
  confirmedInserts: new Set(),
  alreadyUndone: 0,
  notFound: 0,
  unknown: 0,
  skippedOutcomes: { count: 0, updates: 0, secondRecords: 0, examples: [] },
  hiddenUpdates: 0,
  hiddenLater: { count: 0, migrations: [] },
  mayHideOthers: false,
  neededByLater: [],
  others: { deleted: 0, unlinked: 0, examples: [], keys: new Set(), unchecked: [] },
  apiRequests: 0,
  records: new Map(),
};

function renderModal(plan: Partial<UndoPlan>, isUndoing = false) {
  render(
    <MigrationUndoModal
      plan={{ ...EMPTY, ...plan }}
      targetLabel="Target"
      isUndoing={isUndoing}
      canWrite
      canDelete
      onCancel={() => undefined}
      onConfirm={() => undefined}
    />,
  );
}
const getCounts = () => screen.getAllByRole('listitem').map(({ textContent }) => parseInt(textContent ?? '', 10));
const getConfirm = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Undo the migration' });

describe('MigrationUndoModal', () => {
  it('shows what will really be deleted and restored', () => {
    renderModal({ deletes: 10, editedSince: 1, heldBack: 3, heldBackWithOverwrite: 2, restores: 5, restoresEditedSince: 2 });
    expect(getCounts()).toEqual([6, 3]);
    expect(screen.getByText(/^3 records were changed after the migration/)).toBeTruthy();
    expect(screen.getByText(/^3 inserted records are kept/)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(getCounts()).toEqual([8, 5]);
    expect(screen.getByText(/^2 inserted records are kept/)).toBeTruthy();
  });

  it('speaks of one record as one', () => {
    renderModal({ deletes: 3, editedSince: 1, heldBack: 1, heldBackWithOverwrite: 1, unknown: 1 });
    expect(screen.getByText('1 record was changed after the migration. It is kept unless you select the option below.')).toBeTruthy();
    expect(screen.getByText('1 inserted record is kept because records that stay point at it.')).toBeTruthy();
    expect(screen.getByText(/^It is not known whether 1 record was written. Undo does not change it. It is listed under/)).toBeTruthy();
  });

  it('lists what was skipped after a lost response, with the possible match', () => {
    const examples = [
      { sourceId: 's1', sobject: 'Account', name: 'Acme', candidateTargetIds: ['001000000000001AAA'], isSecondRecord: false },
      { sourceId: 's2', sobject: 'Account', name: 'Globex', isSecondRecord: false },
    ];
    renderModal({ skippedOutcomes: { count: 12, updates: 0, secondRecords: 0, examples } });
    const text = screen.getByTestId('migration-undo-skipped-outcomes').textContent;
    expect(text).toContain('12 records may exist in Target: the response to their request was lost.');
    expect(text).toContain('Acme: possible match 001000000000001AAA');
    expect(text).toContain('Globex: no possible match found');
    expect(text).toContain('And 10 more.');
    expect(getConfirm().disabled).toBe(true);
  });

  it('does not send the user to a button that is disabled for a record that was inserted again', () => {
    const second = { sourceId: 's1', sobject: 'Account', name: 'Acme', candidateTargetIds: ['001000000000001AAA'], isSecondRecord: true };
    renderModal({ skippedOutcomes: { count: 1, updates: 0, secondRecords: 1, examples: [second] } });
    const getText = () => screen.getByTestId('migration-undo-skipped-outcomes').textContent;
    expect(getText()).not.toContain('Choose again');
    expect(getText()).toContain(
      'For 1 record the first request may have created a second record. It cannot be matched any more, so delete it in Target yourself.',
    );
    expect(getText()).toContain('Acme: possible second record 001000000000001AAA');
    cleanup();
    const skipped = { sourceId: 's2', sobject: 'Account', name: 'Globex', isSecondRecord: false };
    renderModal({ skippedOutcomes: { count: 2, updates: 0, secondRecords: 1, examples: [second, skipped] } });
    expect(getText()).toContain('Choose again');
    expect(getText()).toContain('For 1 record the first request may have created a second record.');
  });

  it('says why records are kept that an updated record points at which cannot be seen', () => {
    renderModal({ deletes: 4, heldBack: 1, heldBackWithOverwrite: 1, hiddenUpdates: 1 });
    const getText = () => screen.getByTestId('migration-undo-hidden-updates').textContent;
    expect(getText()).toBe(
      'You cannot see 1 updated record any more, or not all of its migrated fields, so it is not restored. Inserted records it may point at are kept, because deleting them could delete it too. Get access to it and undo again, or choose Leave as is for them after the undo.',
    );
    fireEvent.click(screen.getByRole('checkbox'));
    expect(getCounts()).toEqual([3, 0]);
    expect(getText()).toContain('are kept');
  });

  it('says that inserted records are kept for the ones that cannot be found', () => {
    renderModal({ deletes: 3, heldBack: 1, heldBackWithOverwrite: 1, notFound: 1 });
    expect(screen.getByText(/1 inserted record was not found/).textContent).toContain(
      'What it points at is kept, unless it turns out to be deleted.',
    );
  });

  it('says which later migration wrote records that cannot be seen', () => {
    renderModal({ deletes: 4, heldBack: 4, heldBackWithOverwrite: 4, hiddenLater: { count: 2, migrations: ['Second'] } });
    expect(screen.getByTestId('migration-undo-hidden-later').textContent).toBe(
      'You cannot see 2 records that a later migration wrote (Second). All inserted records they could point at are kept. Get access to them, or undo that migration first. You can also choose Leave as is for the inserted records after the undo.',
    );
  });

  it('names the later migrations that need inserted records again', () => {
    renderModal({ deletes: 3, heldBack: 1, heldBackWithOverwrite: 1, neededByLater: ['Second', 'Third'] });
    expect(screen.getByTestId('migration-undo-needed-by-later').textContent).toBe(
      'Undoing a later migration points records back at some of them (Second, Third). Undo that one first to have them deleted.',
    );
  });

  it('warns about records of others that cannot be seen, as long as something is deleted', () => {
    renderModal({ deletes: 2, mayHideOthers: true });
    expect(screen.getByTestId('migration-undo-may-hide-others').textContent).toContain(
      'You do not have access to all records in Target. Records you cannot see that depend on a deleted record are deleted too, or lose their lookup.',
    );
    cleanup();
    renderModal({ deletes: 2, heldBack: 2, heldBackWithOverwrite: 2, mayHideOthers: true });
    expect(screen.queryByTestId('migration-undo-may-hide-others')).toBeNull();
  });

  it('names the later migrations that wrote the same records', () => {
    renderModal({ restores: 3, restoresEditedSince: 2, writtenLater: { count: 2, migrations: ['Second', 'Third'] } });
    expect(screen.getByTestId('migration-undo-written-later').textContent).toBe(
      '2 of them were also written by a later migration (Second, Third). Undo that one first if you want to take back both.',
    );
  });

  it('says what overwriting does to the undo of a later migration, and only then', () => {
    renderModal({ restores: 3, restoresEditedSince: 2, writtenLater: { count: 2, migrations: ['Second'] } });
    expect(screen.getByTestId('migration-undo-overwrite-later').textContent).toBe(
      'This includes records that a later migration wrote (Second). If you undo this migration first, undoing the later one can no longer bring back the right values.',
    );
    cleanup();
    renderModal({ restores: 3, restoresEditedSince: 2 });
    expect(screen.queryByTestId('migration-undo-overwrite-later')).toBeNull();
  });

  it('cannot be confirmed while it would change nothing', () => {
    renderModal({ deletes: 2, editedSince: 1, heldBack: 1 });
    expect(getConfirm().disabled).toBe(true);
    expect(screen.getByText('Nothing would be deleted or restored with these options.')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(getConfirm().disabled).toBe(false);
  });

  it('says which records of others would be lost, and what the choice does to them', () => {
    const example = { sobject: 'Contact', id: '003000000000001AAA', field: 'AccountId', parentId: '001000000000001AAA', isDeleted: true };
    renderModal({
      deletes: 10,
      heldBack: 3,
      others: { deleted: 2, unlinked: 1, examples: [example], keys: new Set(), unchecked: ['Gone__c'] },
    });
    const others = screen.getByTestId('migration-undo-others');
    expect(others.textContent).toContain('Records this migration did not create depend on inserted records.');
    expect(others.textContent).toContain('2 would be deleted, with everything below them');
    expect(others.textContent).toContain('1 would lose a lookup');
    expect(others.textContent).toContain('Contact 003000000000001AAA');
    expect(others.textContent).toContain('The inserted records they depend on are kept');
    expect(screen.getByText(/could not be checked: Gone__c/)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /records of others/ }));
    expect(others.textContent).toContain('2 will be deleted, with everything below them');
    expect(others.textContent).toContain('1 will lose a lookup');
    expect(others.textContent).not.toContain('are kept');
  });

  it('says how many API requests it takes, and when the org has too few left', () => {
    renderModal({ deletes: 1000, apiRequests: 2655, apiRequestsLeft: 2000 });
    expect(screen.getByText(/^About 2,655 API requests/).textContent).toContain('(2,000 left today)');
    expect(screen.getByText(/does not have enough API requests left today/)).toBeTruthy();
    expect(getConfirm().disabled).toBe(false);
  });

  it('says that records were not found, and can still be confirmed', () => {
    renderModal({ deletes: 1, editedSince: 1, notFound: 2 });
    expect(screen.getByText(/2 inserted records were not found/)).toBeTruthy();
    expect((screen.getByText('Undo the migration') as HTMLButtonElement).disabled).toBe(false);
  });

  it('says how many of the records are only known by what the user confirmed', () => {
    renderModal({
      deletes: 3,
      editedSince: 1,
      confirmedInserts: new Set(['a', 'b']),
      records: new Map([
        ['a', 'delete'],
        ['b', 'deleteEdited'],
        ['c', 'delete'],
      ]),
    });
    expect(screen.getByText(/1 of them was matched by you after a lost response/)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByText(/2 of them were matched by you after a lost response/)).toBeTruthy();
  });

  it.each([
    ['nothing was written', {}, false],
    ['only unknown outcomes are left', { unknown: 2 }, false],
    ['only unknown outcomes keep an undo open', { unknown: 2 }, true],
  ])('cannot be confirmed when %s, and says why', (_name, plan, isUndoing) => {
    renderModal(plan, isUndoing);
    expect(getConfirm().disabled).toBe(true);
    expect(screen.getByText(/^There is nothing to delete or restore/)).toBeTruthy();
  });

  it('says which records with an unknown outcome can still be deleted', () => {
    renderModal({ deletes: 1, unknown: 2 }, true);
    expect(screen.getByText(/cancel and match it first/)).toBeTruthy();
    expect(screen.getByText(/delete it in the target org yourself/)).toBeTruthy();
  });

  it('can be confirmed to finish an undo that has nothing left to do', () => {
    renderModal({}, true);
    expect(getConfirm().disabled).toBe(false);
  });

  it('can be confirmed to go on with an undo in which everything left is kept', () => {
    renderModal({ deletes: 1, heldBack: 1, heldBackWithOverwrite: 1 }, true);
    expect(getConfirm().disabled).toBe(false);
  });

  it('can be confirmed when the undo only has to be closed', () => {
    renderModal({ alreadyUndone: 4 });
    expect(getConfirm().disabled).toBe(false);
  });
});
