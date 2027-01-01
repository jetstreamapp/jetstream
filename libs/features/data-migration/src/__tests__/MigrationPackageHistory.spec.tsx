import type { CompiledPlan, LedgerRun, ObjectSettings } from '@jetstream/data-migration-engine';
import { DEFAULT_OBJECT_SETTINGS } from '@jetstream/data-migration-engine';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MigrationPackageHistory } from '../MigrationPackageHistory';

function renderNotice(
  history: LedgerRun['packageHistory'],
  settings: Partial<ObjectSettings> = {},
  onOpenSettings?: (sobject: string) => void,
) {
  const plan = {
    order: ['Account'],
    objects: { Account: { label: 'Account', settings: { ...DEFAULT_OBJECT_SETTINGS, ...settings } } },
  } as unknown as CompiledPlan;
  render(<MigrationPackageHistory history={history} plan={plan} onOpenSettings={onOpenSettings} />);
}

describe('MigrationPackageHistory', () => {
  afterEach(cleanup);

  it('says that records from before are compared and only differences are written, and how to insert them instead', () => {
    renderNotice({ Account: { matched: 3, unrecognized: 0 } }, { writeMode: 'upsert', matchKeys: [{ kind: 'previousRun' }] });
    expect(
      screen.getByText('Account: 3 records were migrated before and are compared with the target. Only differences are written.'),
    ).toBeTruthy();
    expect(screen.getByText(/change the action of the object to Insert/)).toBeTruthy();
  });

  it('warns about duplicates once the action is Insert, and about rows added by hand', () => {
    renderNotice({ Account: { matched: 1, unrecognized: 1 } });
    expect(screen.getByText(/1 record will be inserted again/)).toBeTruthy();
    expect(screen.getByText(/1 row was added by hand/)).toBeTruthy();
  });

  it('does not say that records which were only matched before are updated', () => {
    renderNotice(
      { Account: { matched: 2, linked: 1, unrecognized: 0 } },
      { writeMode: 'upsert', matchKeys: [{ kind: 'previousRun', writtenOnly: true }] },
    );
    expect(
      screen.getByText('Account: 2 records were migrated before and are compared with the target. Only differences are written.'),
    ).toBeTruthy();
    expect(screen.getByText('Account: 1 record that only matched existing records before will be inserted as new records.')).toBeTruthy();
    cleanup();
    renderNotice({ Account: { matched: 0, linked: 3, unrecognized: 0 } }, { writeMode: 'upsert', matchKeys: [{ kind: 'previousRun' }] });
    expect(
      screen.getByText(
        'Account: 3 records that only matched existing records before are compared with the target. Only differences are written.',
      ),
    ).toBeTruthy();
  });

  it('says that nothing is known on this device about records that would be inserted, and opens their settings', () => {
    const onOpenSettings = vi.fn();
    renderNotice({ Account: { matched: 0, unrecognized: 0 } }, {}, onOpenSettings);
    expect(screen.getByText(/This device has no record of an earlier load of this package into this org/)).toBeTruthy();
    expect(screen.getByText(/created again/).textContent).toContain('Account');
    fireEvent.click(screen.getByRole('button', { name: 'Choose a match field for Account' }));
    expect(onOpenSettings).toHaveBeenCalledWith('Account');
    cleanup();
    // The settings are on the same screen
    renderNotice({ Account: { matched: 0, unrecognized: 0 } }, { writeMode: 'upsert', matchKeys: [{ kind: 'previousRun' }] });
    expect(screen.getByText(/created again/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows nothing without history, also for a migration stored by an earlier version', () => {
    renderNotice(undefined);
    renderNotice({ Account: { matched: 0, unrecognized: 2 } }, { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] });
    renderNotice({ Account: { matched: 0, unrecognized: 0 } }, { writeMode: 'update', matchKeys: [{ kind: 'fields', fields: ['Name'] }] });
    expect(screen.queryByTestId('migration-package-history')).toBeNull();
  });
});
