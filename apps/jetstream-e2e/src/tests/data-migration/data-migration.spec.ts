import { ENV } from '@jetstream/api-config';
import { DataMigrationPage, QueryPage, SimulatedSalesforceOrgs } from '@jetstream/test/e2e-utils';
import { expect, test } from '../../fixtures/fixtures';
import { buildMigrationOrgs, getTargetRecords } from '../../utils/data-migration-orgs';
import { enableFeatureFlag } from '../../utils/feature-flag';

const ACME_FILTER = "Name LIKE 'Acme%'";

// One worker, so the flag is not taken away while another test of this file needs it
test.describe.configure({ mode: 'default' });

/** Both orgs are simulated in memory, see `SimulatedSalesforceOrgs`: no Salesforce org is read or written */
test.describe('DATA MIGRATION', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  let orgs: ReturnType<typeof buildMigrationOrgs>;
  let simulation: SimulatedSalesforceOrgs;

  let restoreFeatureFlag: (() => Promise<void>) | undefined;

  test.beforeAll(async () => {
    restoreFeatureFlag = await enableFeatureFlag('data-migration', ENV.EXAMPLE_USER?.id as string);
  });

  // Also runs when a test failed
  test.afterAll(() => restoreFeatureFlag?.());

  test.beforeEach(async ({ page }) => {
    orgs = buildMigrationOrgs();
    simulation = new SimulatedSalesforceOrgs(page, [orgs.source, orgs.target, orgs.production]);
    await simulation.install();
  });

  test.afterEach(() => {
    expect(simulation.unanswered).toEqual([]);
  });

  /** Step 1 with only the account that is called "Acme New" */
  async function selectNewAccount(migration: DataMigrationPage, action: 'create' | 'refresh') {
    await migration.startNewMigration();
    await migration.selectTargetOrg(orgs.target.ui.label);
    await migration.addStartingObject('Account', "Name = 'Acme New'");
    await migration.chooseTargetAction(action);
  }

  test('migrates records, continues after a reload, verifies and undoes', async ({ page, dataMigrationPage: migration }) => {
    const { source, target, targetIds } = orgs;
    const accountFields = ['Name', 'Industry', 'Phone', 'BillingCity', 'Region__c'];
    const contactFields = ['LastName', 'Email', 'External_Id__c', 'AccountId'];
    const accountsBefore = getTargetRecords(target, 'Account', ['Id', ...accountFields]);
    const contactsBefore = getTargetRecords(target, 'Contact', ['Id', ...contactFields]);

    await test.step('Select orgs and records', async () => {
      await migration.goto(source.ui.label);
      await migration.startNewMigration();
      await expect(migration.scope.getByRole('combobox', { name: 'Source org' })).toHaveValue(new RegExp(source.ui.label));

      await migration.selectTargetOrg(target.ui.label);
      await migration.addStartingObject('Account', ACME_FILTER);
      await expect(migration.scopeNode('Account').getByText('3 records').first()).toBeVisible();
      await expect(migration.suggestion('Case')).not.toBeChecked();
      await migration.addSuggestion('Contact');
    });

    await test.step('Choose between new copies and a refresh', async () => {
      await expect(migration.targetAction.getByRole('radio', { checked: true })).toHaveCount(0);
      await expect(migration.readRecordsButton).toBeDisabled();
      await expect(migration.readRecordsButton).toHaveAttribute('title', 'Choose what should happen in the target');

      await migration.chooseTargetAction('refresh');
      // Contact has a unique field in both orgs. Nothing identifies an account, so that is asked.
      await expect(migration.targetAction.getByText('Contact: Upsert, matched on External_Id__c')).toBeVisible();
      await expect(migration.readRecordsButton).toHaveAttribute('title', 'Choose how Account records are matched');
      await migration.selectItem(migration.targetAction, 'Match Account on', 'Name (Name)');
      await migration.readRecords();
    });

    await test.step('Match a lookup that was not found', async () => {
      await migration.expectFocusOnHeading(migration.resolve, 'Match and configure');
      await expect(migration.resolve.getByText('Region__c lookups: 1 of 2 records not found')).toBeVisible();
      await migration.openLookups('Region__c');
      await migration.matchLookup('Region__c', 'West', 'Western territory');
      await expect(migration.resolve.getByText('records not found')).toHaveCount(0);
      await migration.continueToReview();
    });

    await test.step('Choose between two possible matches', async () => {
      await migration.expectFocusOnHeading(migration.review, `Changes to ${target.ui.label}`);
      await expect(migration.review.getByTestId('migration-review-summary')).toContainText('1 need');
      await migration.openMatchDialog(['Acme Twice']);
      const { matchModal } = migration;
      await expect(matchModal.getByRole('radio')).toHaveCount(2);
      await expect(matchModal.getByRole('row', { name: 'BillingCity' })).toContainText('Stavanger');
      await matchModal.getByText(targetIds.twiceInTromso).click();
      await matchModal.getByRole('button', { name: 'Update', exact: true }).click();
      await expect(matchModal).toBeHidden();
      await expect(migration.decisions).toBeHidden();
      await expect(page.locator('body')).not.toBeFocused();
    });

    await test.step('Review and start', async () => {
      await expect(page.getByRole('button', { name: 'Start migration' })).toBeEnabled();
      const previewTable = migration.review.getByTestId('migration-preview-table');
      expect(await migration.getObjectCounts(previewTable, 'Account')).toMatchObject({ Insert: '1', Update: '2' });
      expect(await migration.getObjectCounts(previewTable, 'Contact')).toMatchObject({ Insert: '2', Update: '1' });
      expect(getTargetRecords(target, 'Account', ['Id', ...accountFields])).toEqual(accountsBefore);
    });

    await test.step('Reload in the middle and continue', async () => {
      // Accounts are written, and contacts are looked for in the target when the page goes away
      const accountsWritten = simulation.holdNext(
        'before',
        ({ org, soql }) => org === target && target.salesforce.rows('Account').length === 4 && !!soql?.includes(' FROM Contact '),
      );
      await migration.startMigration(target.ui.label, 'inserts 3 and updates 3 records');
      await accountsWritten;
      page.once('dialog', (dialog) => dialog.accept());
      await page.reload();

      await expect(migration.run.getByText(/^This migration was interrupted/)).toBeVisible();
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      await expect(migration.run.getByText('Finished. 6 records processed.')).toBeVisible();
    });

    await test.step('Results', async () => {
      const resultsTable = migration.run.getByTestId('migration-run-table');
      expect(await migration.getObjectCounts(resultsTable, 'Account')).toEqual({ Inserted: '1', Updated: '2' });
      expect(await migration.getObjectCounts(resultsTable, 'Contact')).toEqual({ Inserted: '2', Updated: '1' });

      const accounts = getTargetRecords(target, 'Account', ['Id', ...accountFields]);
      expect(accounts).toHaveLength(4);
      expect(accounts.find(({ Name }) => Name === 'Acme Existing')).toMatchObject({
        Industry: 'Retail',
        Region__c: targetIds.westRegion,
      });
      // The other record with the same name is as it was
      expect(accounts.filter(({ Name }) => Name === 'Acme Twice').map(({ BillingCity }) => BillingCity)).toEqual(['Stavanger', 'Tromso']);
      const newAccount = accounts.find(({ Name }) => Name === 'Acme New');
      const contacts = getTargetRecords(target, 'Contact', contactFields);
      expect(contacts).toHaveLength(3);
      expect(contacts.find(({ LastName }) => LastName === 'Newman')).toMatchObject({ AccountId: newAccount?.Id });
      expect(contacts.find(({ LastName }) => LastName === 'Twain')).toMatchObject({ AccountId: targetIds.twiceInTromso });
    });

    await test.step('Verify', async () => {
      await migration.run.getByRole('button', { name: 'Verify' }).click();
      await expect(migration.run.getByTestId('migration-verify-result')).toContainText(
        '6 records checked in the target org. No differences found.',
      );
    });

    await test.step('Undo', async () => {
      await migration.run.getByRole('button', { name: 'Undo' }).click();
      const { undoModal } = migration;
      await expect(undoModal.getByText('3 inserted records will be deleted')).toBeVisible();
      await expect(undoModal.getByText('3 updated records will be restored')).toBeVisible();
      // Only for a user who cannot see every record of the target
      await expect(undoModal.getByTestId('migration-undo-may-hide-others')).toBeHidden();
      await undoModal.getByRole('button', { name: 'Undo the migration' }).click();
      await expect(migration.run.getByText('Undo finished. 6 records were deleted or restored.')).toBeVisible();
      await expect(page.locator('body')).not.toBeFocused();
      expect(getTargetRecords(target, 'Account', ['Id', ...accountFields])).toEqual(accountsBefore);
      expect(getTargetRecords(target, 'Contact', ['Id', ...contactFields])).toEqual(contactsBefore);
    });

    await test.step('Find it in the list of migrations', async () => {
      await page.getByRole('button', { name: 'All migrations' }).click();
      await expect(migration.home.getByTestId('migration-runs-table').getByRole('row').filter({ hasText: 'Undone' })).toContainText(
        `${source.ui.label} → ${target.ui.label}`,
      );
      await expect(migration.home.getByText('not connected')).toHaveCount(0);
    });
  });

  test('does not insert records twice when the page is closed before Salesforce answers', async ({
    page,
    dataMigrationPage: migration,
  }) => {
    const { source, target } = orgs;
    await migration.goto(source.ui.label);
    await migration.startNewMigration();
    await migration.selectTargetOrg(target.ui.label);
    await migration.addStartingObject('Account', ACME_FILTER);
    await migration.chooseTargetAction('create');
    await migration.readRecords();
    await migration.continueToReview();

    const recordsStored = simulation.holdNext(
      'after',
      ({ org, salesforceRequest }) => org === target && salesforceRequest?.method === 'POST',
    );
    await migration.startMigration(target.ui.label, 'This inserts 3 records in');
    await recordsStored;
    page.once('dialog', (dialog) => dialog.accept());
    await page.reload();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();

    await expect(migration.decisions.getByText('Needs decision (3)')).toBeVisible();
    await migration.openMatchDialog(['Acme New', 'Acme Existing', 'Acme Twice']);
    await migration.matchModal.getByRole('button', { name: 'Confirm' }).click();
    await expect(migration.matchModal).toBeHidden();

    const resultsTable = migration.run.getByTestId('migration-run-table');
    await expect.poll(() => migration.getObjectCounts(resultsTable, 'Account')).toEqual({ Inserted: '3' });
    // Nothing is left to write, so nothing is left to review
    await expect(migration.run.getByText('Finished. 3 records processed.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Review changes' })).toHaveCount(0);
    await expect(migration.run.getByText('Review the changes before more records are written')).toHaveCount(0);
    expect(target.salesforce.calls.filter(({ op }) => op === 'insert')).toEqual([{ op: 'insert', sobject: 'Account', count: 3 }]);
  });

  test('copies records selected in Query Results', async ({ page, apiRequestUtils, dataMigrationPage: migration }) => {
    const { source, target } = orgs;
    await migration.goto(source.ui.label);
    const queryPage = new QueryPage(page, apiRequestUtils);
    await queryPage.gotoResults(`SELECT Id, Name, (SELECT Id FROM Contacts) FROM Account WHERE ${ACME_FILTER}`);
    await migration.selectRow(page.getByTestId('query-results-page'), 'Acme New');
    await migration.selectRow(page.getByTestId('query-results-page'), 'Acme Twice');
    await page.getByRole('button', { name: 'Record actions' }).click();
    await page.getByRole('menuitem', { name: 'Copy 2 selected records to another org' }).click();

    await expect(migration.scope).toBeVisible();
    await expect(migration.scope.getByTestId('migration-query-notice')).toContainText('2 Account records selected in Query Results.');
    await expect(migration.scope.getByRole('combobox', { name: 'Source org' })).toHaveValue(new RegExp(source.ui.label));
    const selectedIds = source.salesforce
      .rows('Account')
      .filter(({ Name }) => ['Acme New', 'Acme Twice'].includes(Name))
      .map(({ Id }) => Id);
    await expect(migration.scopeNode('Account').getByRole('textbox', { name: /Record Ids/ })).toHaveValue(selectedIds.join('\n'));
    // The subquery comes along as a child object
    await expect(migration.scopeNode('Contact').getByText('2 records').first()).toBeVisible();
    await expect(migration.readRecordsButton).toHaveAttribute('title', 'Select a target org');

    // An empty filter stands for every record, which is not what was selected
    await migration.selectTargetOrg(target.ui.label);
    await migration.chooseTargetAction('create');
    await expect(migration.readRecordsButton).toBeEnabled();
    await migration.selectRecordsBy('Account', 'Filter');
    await expect(migration.readRecordsButton).toBeDisabled();
    await expect(migration.readRecordsButton).toHaveAttribute('title', 'Enter a filter for Account, or select all records');
    const allRecords = migration.scopeNode('Account').getByRole('checkbox', { name: 'All 4 Account records' });
    await expect(allRecords).not.toBeChecked();
    await migration.scopeNode('Account').getByText('All 4 Account records').click();
    await expect(allRecords).toBeChecked();
    await expect(migration.readRecordsButton).toBeEnabled();
  });

  test('adds the parent that every record requires', async ({ dataMigrationPage: migration }) => {
    const { source, target } = orgs;
    await migration.goto(source.ui.label);
    await migration.startNewMigration();
    await migration.selectTargetOrg(target.ui.label);
    await migration.addStartingObject('Warranty__c');
    await expect(migration.suggestion('Account, required')).toBeChecked();
    await migration.chooseTargetAction('create');

    // Only the account of the warranty is matched. The target has it, so no second one is inserted.
    await migration.selectItem(migration.scope, 'Action for Account', 'Insert missing: leave existing unchanged');
    await migration.selectItem(migration.targetAction, 'Match Account on', 'Name (Name)');
    await migration.readRecords();
    await migration.continueToReview();
    await migration.startMigration(target.ui.label, 'This inserts 1 record in');
    await expect(migration.run.getByText('Finished. 2 records processed.')).toBeVisible();
    const accounts = getTargetRecords(target, 'Account', ['Id', 'Name', 'Industry']);
    expect(accounts).toHaveLength(3);
    const existingAccount = accounts.find(({ Name }) => Name === 'Acme Existing');
    expect(existingAccount).toMatchObject({ Industry: 'Wholesale' });
    expect(getTargetRecords(target, 'Warranty__c', ['Name', 'Account__c'])).toEqual([{ Name: 'W-100', Account__c: existingAccount?.Id }]);
  });

  test('asks which record to use when the name and an earlier migration disagree', async ({ page, dataMigrationPage: migration }) => {
    const { source, target } = orgs;
    await migration.goto(source.ui.label);
    await selectNewAccount(migration, 'create');
    await migration.readRecords();
    await migration.continueToReview();
    await migration.startMigration(target.ui.label, 'This inserts 1 record in');
    await expect(migration.run.getByText('Finished. 1 record')).toBeVisible();

    // The migrated account gets another name, and another account has its name now
    const [migrated] = target.salesforce.rows('Account').filter(({ Name }) => Name === 'Acme New');
    const [otherId] = target.salesforce
      .seed('Account', [
        { ...migrated, Name: 'Acme Renamed' },
        { Name: 'Acme New', Industry: 'Banking' },
      ])
      .slice(1);

    await page.getByRole('button', { name: 'All migrations' }).click();
    // What was migrated before is found by the history, unless the user chooses a field
    await selectNewAccount(migration, 'refresh');
    await expect(migration.targetAction).toContainText('Account: Upsert, matched on previously migrated records');
    await migration.readRecords();
    await migration.matchObjectOn('Account', 'Account', 'Name (Name)');
    await migration.continueToReview();
    await expect(migration.decisions).toContainText('The record found by Name is not the one an earlier migration wrote');
    await migration.openMatchDialog(['Acme New']);
    await expect(migration.matchModal.getByRole('radio')).toHaveCount(2);
    await expect(migration.matchModal.getByRole('columnheader').filter({ hasText: otherId })).toContainText('Found by Name');
    const migratedColumn = migration.matchModal.getByRole('columnheader').filter({ hasText: migrated.Id });
    await expect(migratedColumn).toContainText('Written by an earlier migration');
    await migration.matchModal.getByText(migrated.Id).click();
    await migration.matchModal.getByRole('button', { name: 'Update', exact: true }).click();
    await expect(migration.matchModal).toBeHidden();
    await migration.startMigration(target.ui.label, 'This updates 1 record in');
    await expect(migration.run.getByText('Finished. 1 record')).toBeVisible();
    const accounts = getTargetRecords(target, 'Account', ['Id', 'Name', 'Industry']);
    expect(accounts.find(({ Id }) => Id === migrated.Id)).toMatchObject({ Name: 'Acme New', Industry: 'Energy' });
    expect(accounts.find(({ Id }) => Id === otherId)).toMatchObject({ Industry: 'Banking' });
  });

  test('asks before a new record takes the place of one that was migrated for another', async ({ page, dataMigrationPage: migration }) => {
    const { source, target } = orgs;
    await migration.goto(source.ui.label);
    await selectNewAccount(migration, 'create');
    await migration.readRecords();
    await migration.continueToReview();
    await migration.startMigration(target.ui.label, 'This inserts 1 record in');
    await expect(migration.run.getByText('Finished. 1 record')).toBeVisible();
    const [migrated] = getTargetRecords(target, 'Account', ['Id', 'Name', 'Industry']).filter(({ Name }) => Name === 'Acme New');

    // The migrated account is renamed in the source, where a new one has the old name now
    const [renamed] = source.salesforce.rows('Account').filter(({ Name }) => Name === 'Acme New');
    source.salesforce.seed('Account', [
      { ...renamed, Name: 'Acme Renamed' },
      { Name: 'Acme New', Industry: 'Banking', OwnerId: renamed.OwnerId },
    ]);

    await page.getByRole('button', { name: 'All migrations' }).click();
    await selectNewAccount(migration, 'refresh');
    await migration.readRecords();
    await migration.matchObjectOn('Account', 'Account', 'Name (Name)');
    await migration.continueToReview();
    await expect(migration.decisions).toContainText('was written by an earlier migration for another source record');
    await migration.selectRow(migration.decisions, 'Acme New');
    await migration.decisions.getByRole('button', { name: 'Insert', exact: true }).click();
    await expect(migration.decisions).toBeHidden();
    await migration.startMigration(target.ui.label, 'This inserts 1 record in');
    await expect(migration.run.getByText('Finished. 1 record')).toBeVisible();

    const accounts = getTargetRecords(target, 'Account', ['Id', 'Name', 'Industry']).filter(({ Name }) => Name === 'Acme New');
    expect(accounts).toHaveLength(2);
    expect(accounts).toContainEqual(migrated);
    expect(accounts).toContainEqual(expect.objectContaining({ Industry: 'Banking' }));
  });

  test('takes back two migrations of the same record from the last to the first', async ({ page, dataMigrationPage: migration }) => {
    const { source, target } = orgs;
    const accountFields = ['Id', 'Name', 'Industry', 'Phone', 'BillingCity'];
    const accountsBefore = getTargetRecords(target, 'Account', accountFields);
    const getExistingAccount = () => getTargetRecords(target, 'Account', accountFields).find(({ Name }) => Name === 'Acme Existing');

    await test.step('Two migrations update the same account', async () => {
      await migration.goto(source.ui.label);
      await migration.startNewMigration();
      await migration.scope.getByRole('textbox', { name: 'Name', exact: true }).fill('First migration');
      await migration.selectTargetOrg(target.ui.label);
      await migration.addStartingObject('Account', "Name IN ('Acme New', 'Acme Existing')");
      await migration.chooseTargetAction('refresh');
      await migration.selectItem(migration.targetAction, 'Match Account on', 'Name (Name)');
      await migration.readRecords();
      await migration.continueToReview();
      await migration.startMigration(target.ui.label, 'inserts 1 and updates 1 record');
      await expect(migration.run.getByText('Finished. 2 records processed.')).toBeVisible();
      expect(getExistingAccount()).toMatchObject({ Industry: 'Retail' });

      const [sourceAccount] = source.salesforce.rows('Account').filter(({ Name }) => Name === 'Acme Existing');
      source.salesforce.seed('Account', [{ ...sourceAccount, Industry: 'Banking' }]);
      await page.getByRole('button', { name: 'All migrations' }).click();
      await migration.startNewMigration();
      await migration.scope.getByRole('textbox', { name: 'Name', exact: true }).fill('Second migration');
      await migration.selectTargetOrg(target.ui.label);
      await migration.addStartingObject('Account', "Name = 'Acme Existing'");
      await migration.chooseTargetAction('refresh');
      await migration.readRecords();
      await migration.continueToReview();
      await migration.startMigration(target.ui.label, 'This updates 1 record in');
      await expect(migration.run.getByText('Finished. 1 record')).toBeVisible();
      expect(getExistingAccount()).toMatchObject({ Industry: 'Banking' });
    });

    await test.step('Undo of the first keeps the account and names the second', async () => {
      await migration.openMigration('First migration');
      await migration.run.getByRole('button', { name: 'Undo', exact: true }).click();
      const { undoModal } = migration;
      await expect(undoModal.getByText('1 inserted record will be deleted')).toBeVisible();
      await expect(undoModal.getByText('0 updated records will be restored')).toBeVisible();
      await expect(undoModal.getByTestId('migration-undo-written-later')).toContainText('by a later migration (Second migration)');
      await undoModal.getByRole('button', { name: 'Undo the migration' }).click();
      await expect(migration.run.getByRole('heading', { name: 'Undo not finished' })).toBeVisible();
      await expect(migration.decisions.getByRole('row').filter({ hasText: 'Acme Existing' })).toContainText(
        'Also written by the migration "Second migration"',
      );
      expect(getExistingAccount()).toMatchObject({ Industry: 'Banking' });
      expect(getTargetRecords(target, 'Account', accountFields)).toHaveLength(accountsBefore.length);
    });

    await test.step('Undo of the second puts back what the first wrote', async () => {
      await migration.openMigration('Second migration');
      await migration.run.getByRole('button', { name: 'Undo', exact: true }).click();
      await expect(migration.undoModal.getByText('1 updated record will be restored')).toBeVisible();
      await expect(migration.undoModal.getByTestId('migration-undo-written-later')).toBeHidden();
      await migration.undoModal.getByRole('button', { name: 'Undo the migration' }).click();
      await expect(migration.run.getByText('Undo finished. 1 record was deleted or restored.')).toBeVisible();
      expect(getExistingAccount()).toMatchObject({ Industry: 'Retail' });
    });

    await test.step('Continuing the first restores the original value', async () => {
      await migration.openMigration('First migration');
      await expect(migration.decisions).toContainText('No later migration holds this record back any more');
      await page.getByRole('button', { name: 'Continue undo' }).click();
      await expect(migration.undoModal.getByText('1 updated record will be restored')).toBeVisible();
      await migration.undoModal.getByRole('button', { name: 'Undo the migration' }).click();
      await expect(migration.run.getByText('Undo finished. 2 records were deleted or restored.')).toBeVisible();
      expect(getTargetRecords(target, 'Account', accountFields)).toEqual(accountsBefore);
    });
  });

  test('takes back a decision and writes the other answer', async ({ dataMigrationPage: migration }) => {
    const { source, target } = orgs;
    const accountFields = ['Id', 'Name', 'Industry', 'BillingCity'];
    const accountsBefore = getTargetRecords(target, 'Account', accountFields);
    const twiceInStavanger = accountsBefore.find(({ BillingCity }) => BillingCity === 'Stavanger')?.Id as string;
    await migration.goto(source.ui.label);
    await migration.startNewMigration();
    await migration.selectTargetOrg(target.ui.label);
    await migration.addStartingObject('Account', "Name IN ('Acme New', 'Acme Twice')");
    await migration.chooseTargetAction('refresh');
    await migration.selectItem(migration.targetAction, 'Match Account on', 'Name (Name)');
    await migration.readRecords();
    await migration.continueToReview();

    await expect(migration.decisions).toContainText('Needs decision (1)');
    await migration.selectRow(migration.decisions, 'Acme Twice');
    await migration.decisions.getByRole('button', { name: 'Skip', exact: true }).click();
    await expect(migration.decisions).toBeHidden();
    await expect(migration.ownDecisions).toContainText('Your decisions (1)');
    await expect(migration.ownDecisions.getByRole('row').filter({ hasText: 'Acme Twice' })).toContainText('Skip');

    await migration.selectRow(migration.ownDecisions, 'Acme Twice');
    await migration.ownDecisions.getByRole('button', { name: 'Choose again' }).click();
    await expect(migration.ownDecisions).toBeHidden();
    await expect(migration.decisions).toContainText('Needs decision (1)');

    await migration.openMatchDialog(['Acme Twice']);
    await migration.matchModal.getByText(twiceInStavanger).click();
    await migration.matchModal.getByRole('button', { name: 'Update', exact: true }).click();
    await expect(migration.matchModal).toBeHidden();
    await expect(migration.ownDecisions.getByRole('row').filter({ hasText: 'Acme Twice' })).toContainText(twiceInStavanger);
    expect(getTargetRecords(target, 'Account', accountFields)).toEqual(accountsBefore);

    await migration.startMigration(target.ui.label, 'inserts 1 and updates 1 record');
    await expect(migration.run.getByText('Finished. 2 records processed.')).toBeVisible();
    await expect(migration.ownDecisions).toBeHidden();
    const accounts = getTargetRecords(target, 'Account', accountFields);
    expect(accounts).toHaveLength(accountsBefore.length + 1);
    expect(accounts.find(({ Name }) => Name === 'Acme New')).toMatchObject({ Industry: 'Energy' });
    expect(accounts.find(({ Id }) => Id === twiceInStavanger)).toMatchObject({ Industry: 'Media', BillingCity: 'Tromso' });
    // The other possible match and the account that was not selected are as they were
    const untouched = accountsBefore.filter(({ Id }) => Id !== twiceInStavanger);
    expect(accounts).toEqual(expect.arrayContaining(untouched));
  });

  test('keeps the owner of an existing record when the source owner is inactive', async ({ dataMigrationPage: migration }) => {
    const { source, target } = orgs;
    // The same user in both orgs, who may no longer own records in the target
    const leftCompany = { Name: 'Lee Left', Email: 'lee@acme.example.com', IsActive: false };
    const [sourceOwnerId] = source.salesforce.seed('User', [{ ...leftCompany, Username: 'lee@acme.example.com.full' }]);
    const [, targetOwnerId] = target.salesforce.seed('User', [
      { ...leftCompany, Username: 'lee@acme.example.com.uat' },
      { Name: 'Olu Owner', Username: 'olu@acme.example.com.uat', Email: 'olu@acme.example.com', IsActive: true },
    ]);
    [
      { org: source, OwnerId: sourceOwnerId },
      { org: target, OwnerId: targetOwnerId },
    ].forEach(({ org: { salesforce }, OwnerId }) => {
      const [account] = salesforce.rows('Account').filter(({ Name }) => Name === 'Acme Existing');
      salesforce.seed('Account', [{ ...account, OwnerId }]);
    });

    await migration.goto(source.ui.label);
    await migration.startNewMigration();
    await migration.selectTargetOrg(target.ui.label);
    await migration.addStartingObject('Account', "Name = 'Acme Existing'");
    await migration.chooseTargetAction('refresh');
    await migration.selectItem(migration.targetAction, 'Match Account on', 'Name (Name)');
    await migration.readRecords();
    await migration.continueToReview();
    await migration.startMigration(target.ui.label, 'This updates 1 record in');
    await expect(migration.run.getByTestId('migration-outcome')).toContainText('Existing records keep the value they had');
    const accounts = getTargetRecords(target, 'Account', ['Name', 'Industry', 'OwnerId']);
    expect(accounts).toContainEqual({ Name: 'Acme Existing', Industry: 'Retail', OwnerId: targetOwnerId });
  });

  test('keeps the action of a recipe when a match field is chosen', async ({ dataMigrationPage: migration }) => {
    const { source, target } = orgs;
    await migration.goto(source.ui.label);
    await migration.startFromRecipe({
      schemaVersion: 1,
      id: 'link-accounts',
      name: 'Link accounts',
      roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root', where: ACME_FILTER }, children: [] }],
      objects: { Account: { writeMode: 'useExisting', matchKeys: [] } },
    });
    await migration.selectTargetOrg(target.ui.label);
    await expect(migration.targetAction).toContainText('Account: Link to existing');
    await migration.selectItem(migration.targetAction, 'Match Account on', 'Name (Name)');
    await expect(migration.targetAction).toContainText('Account: Link to existing, matched on Name');
    await migration.readRecords();
    await expect(migration.resolve.getByTestId('migration-object-row-Account')).toContainText('Link to existing');
  });

  test('refuses a production org as the target', async ({ dataMigrationPage: migration }) => {
    const { source, target, production } = orgs;
    await migration.goto(source.ui.label);
    await migration.startNewMigration();
    await migration.addStartingObject('Account', ACME_FILTER);
    await migration.selectTargetOrg(production.ui.label);

    const reason = `${production.ui.label} is not a sandbox. For now, records can only be migrated to sandbox and scratch orgs.`;
    await expect(migration.scope.getByText(reason)).toBeVisible();
    await expect(migration.targetAction).toBeHidden();
    await expect(migration.readRecordsButton).toBeDisabled();
    await expect(migration.readRecordsButton).toHaveAttribute('title', reason);

    await migration.selectTargetOrg(target.ui.label);
    await expect(migration.scope.getByText(reason)).toBeHidden();
    await expect(migration.targetAction).toBeVisible();
  });
});
