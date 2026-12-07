import { Locator, Page, expect } from '@playwright/test';
import { fillSalesforceLoginForm } from '../salesforce-login.utils';
import { AuthenticationPage } from './AuthenticationPage.model';

const ButtonAction = {
  query: 'Query Records',
  load: 'Load Records',
  automationControl: 'Automation Control',
  managePermissions: 'Manage Permissions',
  deploy: 'Deploy and View Metadata',
  apex: 'Anonymous Apex',
  editRecord: 'Edit Current Record',
  viewRecord: 'View Current Record',
};

export class WebExtensionPage {
  readonly page: Page;
  readonly extensionId: string;

  readonly sfdcButton: Locator;

  constructor(page: Page, extensionId: string) {
    this.page = page;
    this.extensionId = extensionId;

    this.sfdcButton = page.getByTestId('jetstream-ext-page-button');
  }

  get baseExtensionUrl() {
    // FIXME: needs to be cross-environment
    return `chrome-extension://${this.extensionId}`;
  }

  async gotoPopup() {
    await this.page.goto(`${this.baseExtensionUrl}/popup.html`);
  }

  async loginToSalesforce(url: string, username: string, password: string) {
    await this.page.goto(url);

    await fillSalesforceLoginForm(this.page, username, password);

    await this.page.getByRole('button', { name: 'Log In' }).click();

    await expect(this.page.getByRole('button', { name: 'App Launcher' })).toBeVisible();
  }

  async loginToJetstream(email: string, password: string) {
    await this.gotoPopup();

    const jetstreamExtAuthPagePromise = this.page.waitForEvent('popup');

    await this.page.getByRole('link', { name: 'Sign in' }).click();

    const jetstreamExtAuthPage = await jetstreamExtAuthPagePromise;

    const tempAuthPage = new AuthenticationPage(jetstreamExtAuthPage);
    await tempAuthPage.fillOutLoginForm(email, password);

    await expect(jetstreamExtAuthPage.getByText(/successfully authenticated/i)).toBeVisible();
    await jetstreamExtAuthPage.close();
  }

  async logout() {
    await this.gotoPopup();
    await this.page.getByRole('button', { name: 'Log Out' }).click();
  }

  async openPageTools() {
    const opened = this.page.context().waitForEvent('page');
    await this.sfdcButton.click();
    const tools = await opened;
    await expect(tools).toHaveURL((url) => url.href.startsWith(this.baseExtensionUrl + '/popup.html?'));
    const confirm = tools.getByRole('button', { name: 'Use this account' });
    const actions = tools.getByTestId('jetstream-ext-popup-body');
    await expect(confirm.or(actions)).toBeVisible();
    if (await confirm.isVisible()) {
      await confirm.click();
    }
    await expect(actions).toBeVisible();
    return tools;
  }

  async goToAction(action: keyof typeof ButtonAction) {
    const tools = await this.openPageTools();
    const opened = tools.waitForEvent('popup');
    await tools.getByRole('link', { name: ButtonAction[action], exact: true }).click();
    return opened;
  }
}
