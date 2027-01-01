import { expect, test, type Page } from '@playwright/test';

/**
 * SSO against https://github.com/ssojet/mock-idp, which answers the way Okta, Entra ID and Google Workspace do.
 * The other SSO specs build their own responses; this one checks a real request and response round trip.
 *
 * Needs the mock IdP and its teams first: `pnpm sso:mock-idp`, then run with `E2E_MOCK_IDP=true`.
 */
test.skip(!process.env.E2E_MOCK_IDP, 'Requires mock-idp, see `pnpm sso:mock-idp`');
test.use({ storageState: { cookies: [], origins: [] } });

// The IdP is on 127.0.0.1 and the app on localhost, so its responses arrive as cross-site POSTs
const IDP_URL = 'http://127.0.0.1:7070';

const SAML_PROVIDERS = [
  { provider: 'Okta', slug: 'okta', domain: 'okta.sso.example' },
  { provider: 'Entra ID', slug: 'entra', domain: 'entra.sso.example' },
  { provider: 'Google Workspace', slug: 'google', domain: 'google.sso.example' },
];

/** Without asking for JSON, a logged out request is redirected to a page that answers 200 */
function getProfile(page: Page) {
  return page.request.get('/api/me', { headers: { Accept: 'application/json' } });
}

async function submitSsoEmail(page: Page, email: string) {
  await expect(page.getByLabel('Email Address')).toHaveValue(email);
  await page.getByLabel('Email Address').press('Enter');
}

async function startFromLoginPage(page: Page, email: string) {
  await page.goto(`/auth/login/?${new URLSearchParams({ method: 'sso', email })}`);
  await submitSsoEmail(page, email);
}

async function pickIdpUser(page: Page, email: string) {
  await page.getByRole('button', { name: email }).click();
}

/**
 * Waits for the redirect into the app, accepting the terms of service on a user's first login, then checks that there
 * is a session. Only the request is awaited because the app can be on a dev server that is not running.
 */
async function expectLogin(page: Page, email: string, action: () => Promise<unknown>) {
  const appRequest = page.waitForRequest((request) => new URL(request.url()).pathname.startsWith('/app'));
  await action();

  const terms = page.getByRole('checkbox', { name: /I have read and agree/ });
  const needsTerms = await Promise.race([appRequest.then(() => false), terms.waitFor().then(() => true)]);
  if (needsTerms) {
    await terms.check();
    await page.getByRole('button', { name: 'Accept and Continue' }).click();
  }
  await appRequest;

  const response = await getProfile(page);
  expect(response.ok()).toBe(true);
  expect(await response.text()).toContain(email);
}

for (const { provider, slug, domain } of SAML_PROVIDERS) {
  test.describe(`${provider} SAML`, () => {
    const tileUrl = `${IDP_URL}/t/jetstream-${slug}-saml/saml/jetstream/init`;

    test('logs in from the login page', async ({ page }) => {
      const email = `bob@${domain}`;
      await startFromLoginPage(page, email);
      await expectLogin(page, email, () => pickIdpUser(page, email));
    });

    test('confirms the first tile click and logs in directly on the next one', async ({ page }) => {
      const email = `alice@${domain}`;

      await page.goto(tileUrl);
      await pickIdpUser(page, email);
      await page.waitForURL((url) => url.pathname.startsWith('/auth/login'));
      await expectLogin(page, email, () => submitSsoEmail(page, email));

      // Logged out in the background, which cannot collide with a page that is still loading
      await page.request.get('/api/auth/logout');
      expect((await getProfile(page)).ok()).toBe(false);

      // The IdP still has its session, so nothing is clicked between the tile and the app
      await expectLogin(page, email, () => page.goto(tileUrl).catch(() => undefined));
    });
  });
}

test.describe('Okta OIDC', () => {
  test('logs in from the login page', async ({ page }) => {
    const email = 'bob@oidc.sso.example';
    await startFromLoginPage(page, email);
    await expectLogin(page, email, () => pickIdpUser(page, email));
  });
});
