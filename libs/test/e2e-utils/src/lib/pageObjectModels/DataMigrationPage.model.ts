import { expect, Locator, Page } from '@playwright/test';

export class DataMigrationPage {
  readonly page: Page;
  readonly home: Locator;
  /** Step 1: orgs and records */
  readonly scope: Locator;
  /** Step 3: match and configure */
  readonly resolve: Locator;
  /** Step 4 */
  readonly review: Locator;
  /** Step 5: progress and results */
  readonly run: Locator;
  readonly targetAction: Locator;
  readonly decisions: Locator;
  /** What the user decided and can still take back */
  readonly ownDecisions: Locator;
  readonly matchModal: Locator;
  readonly undoModal: Locator;
  readonly readRecordsButton: Locator;
  readonly continueToReviewButton: Locator;

  constructor(page: Page) {
    this.page = page;
    this.home = page.getByTestId('migration-home');
    this.scope = page.getByTestId('migration-scope');
    this.resolve = page.getByTestId('migration-resolve');
    this.review = page.getByTestId('migration-review');
    this.run = page.getByTestId('migration-run');
    this.targetAction = this.scope.getByTestId('migration-target-action');
    this.decisions = page.getByTestId('migration-decisions');
    this.ownDecisions = page.getByTestId('migration-decided');
    this.matchModal = page.getByTestId('migration-match-modal');
    this.undoModal = page.getByTestId('migration-undo-modal');
    this.readRecordsButton = page.getByRole('button', { name: 'Read records' });
    this.continueToReviewButton = page.getByRole('button', { name: 'Continue to review' });
  }

  /** Opens the list of migrations with this org selected in the header, which becomes the source of a new one */
  async goto(orgLabel: string) {
    await this.page.goto('/app');
    await this.page.getByPlaceholder('Select an Org').click();
    await this.page.getByRole('option', { name: orgLabel }).click();
    await this.page.goto('/app/data-migration');
    await expect(this.home).toBeVisible();
  }

  async startNewMigration() {
    await this.page.getByRole('button', { name: 'New migration' }).click();
    await expect(this.scope).toBeVisible();
  }

  /** Leaves the open migration for another one of the list */
  async openMigration(name: string) {
    await this.page.getByRole('button', { name: 'All migrations' }).click();
    await this.home.getByTestId('migration-runs-table').getByRole('button', { name, exact: true }).click();
    await expect(this.run).toBeVisible();
  }

  /** Imports a recipe file into the list of saved recipes and starts a migration with it */
  async startFromRecipe(recipe: { name: string } & Record<string, unknown>) {
    const [fileChooser] = await Promise.all([
      this.page.waitForEvent('filechooser'),
      this.page.getByRole('button', { name: 'Import recipe' }).click(),
    ]);
    await fileChooser.setFiles({ name: 'test.recipe.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(recipe)) });
    const savedRecipe = this.home.getByTestId('migration-recipes-table').getByRole('row').filter({ hasText: recipe.name });
    await savedRecipe.getByRole('button', { name: 'Use' }).click();
    await expect(this.scope).toBeVisible();
  }

  /** The list can be rendered outside of the field it belongs to, and only one is open at a time */
  async selectItem(container: Locator, label: string, item: string | RegExp) {
    await container.getByRole('combobox', { name: label }).click();
    await this.page.getByRole('option', { name: item }).click();
  }

  scopeNode(sobject: string) {
    return this.scope.getByTestId(`migration-scope-node-${sobject}`);
  }

  async selectTargetOrg(orgLabel: string) {
    await this.selectItem(this.scope, 'Target org', orgLabel);
  }

  async addStartingObject(sobject: string, filter?: string) {
    await this.selectItem(this.scope, 'Object', `(${sobject})`);
    if (filter) {
      await this.scopeNode(sobject).getByRole('textbox', { name: 'Filter' }).fill(filter);
    }
  }

  /** How the records of a starting object are chosen */
  async selectRecordsBy(sobject: string, by: 'Filter' | 'Record Ids') {
    const group = this.scopeNode(sobject).getByRole('radiogroup', { name: 'Select records by' });
    await group.getByText(by, { exact: true }).click();
    await expect(group.getByRole('radio', { name: by })).toBeChecked();
  }

  suggestion(sobject: string) {
    return this.scope.getByTestId('migration-scope-suggestions').getByRole('checkbox', { name: sobject });
  }

  /** The checkbox itself is hidden behind the one Salesforce styles, which takes the click */
  async addSuggestion(sobject: string) {
    await this.scope.getByTestId('migration-scope-suggestions').getByText(sobject, { exact: true }).click();
    await expect(this.suggestion(sobject)).toBeChecked();
    await expect(this.scopeNode(sobject)).toBeVisible();
  }

  async chooseTargetAction(action: 'create' | 'refresh') {
    const name = action === 'create' ? /^Create new copies/ : /^Refresh records that already exist/;
    await this.targetAction.getByText(name).click();
    await expect(this.targetAction.getByRole('radio', { name })).toBeChecked();
  }

  async readRecords() {
    await expect(this.readRecordsButton).toBeEnabled();
    await this.readRecordsButton.click();
    await expect(this.resolve).toBeVisible();
  }

  /** Changes in the match step how the existing records of an object are found */
  async matchObjectOn(sobject: string, label: string, field: string) {
    const toggle = this.resolve.getByTestId(`migration-object-row-${sobject}`).getByRole('button', { name: label });
    // The settings are open already when it is the only object
    if ((await toggle.getAttribute('aria-expanded')) === 'false') {
      await toggle.click();
    }
    const settings = this.resolve.getByTestId(`migration-object-${sobject}`);
    await this.selectItem(settings, 'Match on', field);
    await expect(settings.getByRole('combobox', { name: 'Match on' })).toHaveValue(field);
  }

  async openLookups(label: string) {
    await this.resolve.getByRole('tab', { name: `${label} lookups` }).click();
  }

  lookups(sobject: string) {
    return this.resolve.getByTestId(`migration-references-${sobject}`);
  }

  /** The label that Salesforce styles as the checkbox lies on top of the real one and takes the click */
  async selectRow(container: Locator, text: string) {
    const row = container.getByRole('row').filter({ hasText: text });
    await row.locator('.slds-checkbox').click();
    await expect(row.getByRole('checkbox')).toBeChecked();
  }

  /** Points every lookup to a source record at a record of the target org */
  async matchLookup(sobject: string, sourceName: string, targetName: string) {
    const lookups = this.lookups(sobject);
    await this.selectRow(lookups, sourceName);
    await this.selectItem(lookups, 'Target record for the selected rows', targetName);
    await lookups.getByRole('button', { name: 'Use for 1 selected' }).click();
    const row = lookups.getByRole('row').filter({ hasText: sourceName });
    await expect(row).toContainText('Chosen by you');
    await expect(row).toContainText(targetName);
  }

  async continueToReview() {
    await expect(this.continueToReviewButton).toBeEnabled();
    await this.continueToReviewButton.click();
    await expect(this.review).toBeVisible();
    await expect(this.review.getByTestId('migration-preview-table')).toBeVisible();
  }

  async openMatchDialog(recordNames: string[]) {
    for (const recordName of recordNames) {
      await this.selectRow(this.decisions, recordName);
    }
    await this.decisions.getByRole('button', { name: 'Match to existing' }).click();
    await expect(this.matchModal).toBeVisible();
  }

  /** The heading of the open step has the focus, so a keyboard or screen reader user continues there */
  async expectFocusOnHeading(step: Locator, name: string) {
    await expect(step.getByRole('heading', { name, exact: true })).toBeFocused();
  }

  /** `summary` is what the confirmation says will be written */
  async startMigration(targetLabel: string, summary: string) {
    const startButton = this.page.getByRole('button', { name: 'Start migration' });
    await expect(startButton).toBeEnabled();
    await startButton.click();
    const confirmModal = this.page.getByTestId('migration-confirm-modal');
    await expect(confirmModal).toContainText(summary);
    await confirmModal.getByRole('button', { name: `Write to ${targetLabel}` }).click();
    await expect(this.run).toBeVisible();
  }

  /** A row of the table with what happens or happened to each object, as text by column */
  async getObjectCounts(table: Locator, objectLabel: string): Promise<Record<string, string>> {
    const headers = await table.locator('thead th').allInnerTexts();
    const row = table.getByRole('row').filter({ has: this.page.getByRole('rowheader', { name: objectLabel, exact: true }) });
    const cells = await row.locator('th, td').allInnerTexts();
    return Object.fromEntries(headers.slice(1).map((header, i) => [header.trim(), cells[i + 1].trim()]));
  }
}
