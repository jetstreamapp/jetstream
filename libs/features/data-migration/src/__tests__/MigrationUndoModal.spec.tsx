import type { UndoPlan } from '@jetstream/data-migration-engine';
import { fireEvent, render, screen } from '@testing-library/react';
import { MigrationUndoModal } from '../MigrationUndoModal';

const EMPTY: UndoPlan = {
  deletes: 0,
  restores: 0,
  editedSince: 0,
  restoresEditedSince: 0,
  heldBack: 0,
  heldBackWithOverwrite: 0,
  alreadyUndone: 0,
  unknown: 0,
};

function renderModal(plan: Partial<UndoPlan>) {
  render(
    <MigrationUndoModal
      plan={{ ...EMPTY, ...plan }}
      targetLabel="Target"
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

  it('cannot be confirmed while it would change nothing', () => {
    renderModal({ deletes: 2, editedSince: 1, heldBack: 1 });
    expect(getConfirm().disabled).toBe(true);
    expect(screen.getByText('Nothing would be deleted or restored with these options.')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(getConfirm().disabled).toBe(false);
  });

  it('can be confirmed when the undo only has to be closed', () => {
    renderModal({ alreadyUndone: 4 });
    expect(getConfirm().disabled).toBe(false);
  });
});
