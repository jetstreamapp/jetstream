import type { MigrationRecipe } from '@jetstream/data-migration-engine';
import { DEFAULT_OBJECT_SETTINGS } from '@jetstream/data-migration-engine';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MigrationFieldFixModal } from '../MigrationFieldFixModal';
import type { MigrationRunHandle } from '../useMigrationRun';

// The shared state asks the server who is signed in as soon as it is loaded
vi.mock('@jetstream/ui/app-state', () => ({}));

const FIELD = { source: 'Description', target: 'Description', label: 'Description', required: false };

type RecipeChange = (recipe: Pick<MigrationRecipe, 'objects'>) => Pick<MigrationRecipe, 'objects'>;

function buildMigration(constants: Record<string, unknown>, saved: boolean) {
  const updateRecipe = vi.fn(async (_change: RecipeChange) => saved);
  const migration = {
    controller: {
      plan: {
        objects: {
          Account: { sobject: 'Account', label: 'Account', candidateFields: [FIELD], settings: { ...DEFAULT_OBJECT_SETTINGS, constants } },
        },
      },
      describes: { target: { Account: { fields: [{ name: 'Description', label: 'Description', type: 'string', updateable: true }] } } },
    },
    run: { extract: {}, stats: {} },
    error: saved ? null : 'This migration is running in another tab.',
    updateRecipe,
  } as unknown as MigrationRunHandle;
  return { migration, updateRecipe };
}

const getRadio = (name: string) => screen.getByRole<HTMLInputElement>('radio', { name });

describe('MigrationFieldFixModal', () => {
  afterEach(cleanup);

  it('shows what is set now and replaces it with the new choice', async () => {
    const { migration, updateRecipe } = buildMigration({ Description: 'Fixed text' }, true);
    const onClose = vi.fn();
    render(<MigrationFieldFixModal migration={migration} sobject="Account" field="Description" onClose={onClose} />);
    expect(getRadio('Fixed value for all records').checked).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Value').value).toBe('Fixed text');

    fireEvent.click(getRadio('Exclude field'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const [change] = updateRecipe.mock.calls[0];
    expect(change({ objects: {} }).objects.Account).toEqual({
      fields: { mode: 'allExcept', names: ['Description'] },
      constants: {},
      valueMap: {},
    });
  });

  it('stays open with the reason when the change could not be saved', async () => {
    const { migration } = buildMigration({}, false);
    const onClose = vi.fn();
    render(<MigrationFieldFixModal migration={migration} sobject="Account" field="Description" onClose={onClose} />);
    expect(getRadio('Copy as is').checked).toBe(true);
    fireEvent.click(getRadio('Exclude field'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('This migration is running in another tab.')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(getRadio('Exclude field').checked).toBe(true);
  });
});
