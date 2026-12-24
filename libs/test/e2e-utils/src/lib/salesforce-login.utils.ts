import { Page } from '@playwright/test';

/**
 * Fill in the username and password on a Salesforce login page.
 *
 * Salesforce serves two variants of this page. `login.salesforce.com` renders the username and password
 * fields together, but My Domain login pages are identity-first: the username has to be submitted before
 * the password field is rendered at all.
 *
 * Submitting the completed form is left to the caller so that it can register navigation or popup
 * listeners before the login is triggered.
 */
export async function fillSalesforceLoginForm(page: Page, username: string, password: string) {
  const usernameInput = page.getByLabel('Username');
  const passwordInput = page.getByLabel('Password');

  await usernameInput.click();
  await usernameInput.fill(username);

  // Both fields ship in the same response on the combined page, so a missing password field here means
  // Salesforce served the identity-first page and is waiting on the username before revealing it.
  if ((await passwordInput.count()) === 0) {
    await page.getByRole('button', { name: 'Log In' }).click();
  }

  await passwordInput.click();
  // Keep the password out of Playwright reports, which CI publishes. The value given to `fill()` ends up
  // in the step title even when the test passes and tracing is off, whereas `evaluate()` arguments are
  // not reported. Hiding the field keeps its value out of the page snapshot saved when a test fails, which
  // includes visible elements even if they are `aria-hidden`. A hidden field is still submitted.
  await passwordInput.evaluate((element, value) => {
    (element as HTMLElement).style.visibility = 'hidden';
    (element as HTMLInputElement).value = value;
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }, password);
}
