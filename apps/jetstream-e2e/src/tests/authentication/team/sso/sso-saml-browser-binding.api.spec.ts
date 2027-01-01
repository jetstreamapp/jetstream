import { prisma } from '@jetstream/api-config';
import { expect, test, type Page } from '@playwright/test';
import { cleanupSsoFixture, createSsoFixture } from '../../../../utils/auth-fixtures';
import {
  buildSignedSamlResponse,
  getAuthnRequestIdFromRedirectUrl,
  idpCertificate,
  idpCertificateBase64,
  initiateSamlLoginAndGetRequestId,
} from '../../../../utils/saml-test-utils';

test.use({ storageState: { cookies: [], origins: [] } });

/**
 * A SAML response only logs in the browser that asked for it. A response nobody asked for (an identity provider
 * tile) never logs anyone in: it starts a login for a team the browser has logged in to before, and otherwise
 * sends the user to the login page.
 */
test.describe('SAML logins are tied to the browser that started them', () => {
  let fixture: Awaited<ReturnType<typeof createSsoFixture>>;
  const acsUrl = () => `/api/auth/sso/saml/${fixture.teamId}/acs`;
  const userCount = (email: string) => prisma.user.count({ where: { email } });

  test.beforeAll(async () => {
    fixture = await createSsoFixture({
      ssoProvider: 'SAML',
      seedUser: false,
      addTeamMember: false,
      samlIdpCertificate: idpCertificate,
    });
    await prisma.samlConfiguration.update({
      where: { loginConfigId: fixture.loginConfigId },
      data: { idpCertificate: idpCertificateBase64 },
    });
  });

  test.afterAll(async () => {
    await cleanupSsoFixture(fixture);
  });

  test('a response is refused in a browser that did not start the login it answers', async ({ request, playwright, baseURL }) => {
    const email = `other-browser@${fixture.domain}`;
    const requestId = await initiateSamlLoginAndGetRequestId(request, email);
    const samlResponse = buildSignedSamlResponse(fixture.teamId, email, requestId);

    const otherBrowser = await playwright.request.newContext({ baseURL });
    try {
      const res = await otherBrowser.post(acsUrl(), { data: { SAMLResponse: samlResponse }, maxRedirects: 0 });

      expect(res.headers()['location']).toContain('/auth/login/?error=InvalidSession');
      expect(await userCount(email)).toBe(0);
    } finally {
      await otherBrowser.dispose();
    }
  });

  /**
   * Anyone relaying a response can write the request this browser is waiting on into the unsigned <Response>. The
   * server relies on node-saml to only report a request ID the identity provider signed, which this pins.
   */
  test('a response that names the pending request only where it is unsigned is not a login', async ({ request }) => {
    const email = `unsigned-request-id@${fixture.domain}`;
    const requestId = await initiateSamlLoginAndGetRequestId(request, email);
    const samlResponse = buildSignedSamlResponse(fixture.teamId, email, { response: requestId });

    const res = await request.post(acsUrl(), { data: { SAMLResponse: samlResponse }, maxRedirects: 0 });

    const loginPage = new URL(res.headers()['location'], 'http://localhost');
    expect(loginPage.pathname).toBe('/auth/login/');
    expect(await userCount(email)).toBe(0);
  });

  test('a response nobody asked for sends a browser that has never logged in to the login page', async ({ request }) => {
    const email = `tile-first-time@${fixture.domain}`;
    const samlResponse = buildSignedSamlResponse(fixture.teamId, email);

    const res = await request.post(acsUrl(), { data: { SAMLResponse: samlResponse, RelayState: '/app/query' }, maxRedirects: 0 });

    // Nobody is logged in: the login page opens on the SSO step, with what the identity provider said filled in
    const loginPage = new URL(res.headers()['location'], 'http://localhost');
    expect(loginPage.pathname).toBe('/auth/login/');
    expect(loginPage.searchParams.get('method')).toBe('sso');
    expect(loginPage.searchParams.get('email')).toBe(email);
    expect(loginPage.searchParams.get('returnUrl')).toMatch(/^http:\/\/localhost:\d+\/app\/query$/);
    expect(await userCount(email)).toBe(0);
  });

  test('the first click on a tile only needs confirming on the login page', async ({ page, baseURL }) => {
    const email = `tile-confirm@${fixture.domain}`;
    const appOrigin = new URL(baseURL as string).origin;
    const identityProvider = await mockIdentityProvider(page, `${appOrigin}${acsUrl()}`);

    await identityProvider.postResponse(buildSignedSamlResponse(fixture.teamId, email));
    await page.waitForURL((url) => url.origin === appOrigin && url.pathname.startsWith('/auth/login'));
    await expect(page.getByLabel('Email Address')).toHaveValue(email);
    expect(await userCount(email)).toBe(0);

    // Confirming starts a login from this browser, which the identity provider's answer can then complete
    await page.getByLabel('Email Address').press('Enter');
    await page.waitForURL((url) => url.searchParams.has('SAMLRequest'));
    const requestId = await getAuthnRequestIdFromRedirectUrl(page.url());

    await identityProvider.postResponse(buildSignedSamlResponse(fixture.teamId, email, requestId));
    await page.waitForURL((url) => url.origin === appOrigin && !url.pathname.startsWith('/auth/login'));
    expect(page.url()).not.toContain('error=');
    expect(await userCount(email)).toBe(1);
  });

  test('a response nobody asked for starts a login in a browser that has logged in to the team before', async ({ request }) => {
    const email = `tile-returning@${fixture.domain}`;

    // First login, started from the login page: this is what makes the browser known to the team
    const firstRequestId = await initiateSamlLoginAndGetRequestId(request, email);
    await request.post(acsUrl(), {
      data: { SAMLResponse: buildSignedSamlResponse(fixture.teamId, email, firstRequestId) },
      maxRedirects: 0,
    });
    expect(await userCount(email)).toBe(1);

    // Tile click: the response is not accepted as a login, the browser is sent back to the identity provider
    const tileRes = await request.post(acsUrl(), {
      data: { SAMLResponse: buildSignedSamlResponse(fixture.teamId, email), RelayState: '/app/query' },
      maxRedirects: 0,
    });
    const identityProviderUrl = new URL(tileRes.headers()['location']);
    expect(`${identityProviderUrl.origin}${identityProviderUrl.pathname}`).toBe('https://idp.test/sso');
    // The page the tile points at is carried over as one of our own URLs
    expect(identityProviderUrl.searchParams.get('RelayState')).toMatch(/^http:\/\/localhost:\d+\/app\/query$/);

    // The identity provider answers the request that was just started, which logs the browser in
    const tileRequestId = await getAuthnRequestIdFromRedirectUrl(identityProviderUrl.toString());
    const loginRes = await request.post(acsUrl(), {
      data: { SAMLResponse: buildSignedSamlResponse(fixture.teamId, email, tileRequestId), RelayState: '/app/query' },
      maxRedirects: 0,
    });
    const location = loginRes.headers()['location'];
    expect(location).not.toContain('error=');
    expect(location).not.toContain('method=sso');
  });

  /**
   * The identity provider answers with a cross-site form POST, which is the one request browsers leave most cookies
   * off. This runs the flow in a real browser to check the cookies the login depends on survive it.
   */
  test('a real browser keeps the login cookies across the cross-site POST from the identity provider', async ({ page, baseURL }) => {
    const email = `real-browser@${fixture.domain}`;
    const appOrigin = new URL(baseURL as string).origin;
    const identityProvider = await mockIdentityProvider(page, `${appOrigin}${acsUrl()}`);

    // Login started from the login page: the response is only accepted if the browser sends the request cookie back
    const requestId = await initiateSamlLoginAndGetRequestId(page.request, email);
    await identityProvider.postResponse(buildSignedSamlResponse(fixture.teamId, email, requestId));
    await page.waitForURL((url) => url.origin === appOrigin);
    expect(page.url()).not.toContain('error=');
    expect(await userCount(email)).toBe(1);

    // Tile click: the browser is only sent back to the identity provider if it sends the remembered team back
    // (a redirect is not passed to the mocked identity provider, so it is observed as a request instead)
    const loginRequest = page.waitForRequest((request) => new URL(request.url()).searchParams.has('SAMLRequest'));
    await identityProvider.postResponse(buildSignedSamlResponse(fixture.teamId, email));
    const tileRequestId = await getAuthnRequestIdFromRedirectUrl((await loginRequest).url());

    await identityProvider.postResponse(buildSignedSamlResponse(fixture.teamId, email, tileRequestId));
    await page.waitForURL((url) => url.origin === appOrigin);
    expect(page.url()).not.toContain('error=');
    expect(page.url()).not.toContain('method=sso');
  });
});

/**
 * Stands in for the identity provider's site, which is a different site from the app: `postResponse` opens a page there
 * that submits the response to the ACS URL the way an identity provider does.
 */
async function mockIdentityProvider(page: Page, acsUrl: string) {
  let samlResponse: string | undefined;

  await page.route('https://idp.test/**', (route) => {
    const isLoginRequest = new URL(route.request().url()).searchParams.has('SAMLRequest');
    const body =
      isLoginRequest || !samlResponse
        ? '<p>Identity provider</p>'
        : `<form method="post" action="${acsUrl}"><input type="hidden" name="SAMLResponse" value="${samlResponse}" /></form>
           <script>document.forms[0].submit()</script>`;
    return route.fulfill({ contentType: 'text/html', body });
  });

  return {
    postResponse: async (response: string) => {
      samlResponse = response;
      // The page navigates away as soon as it loads, so only wait for it to be requested
      await page.goto('https://idp.test/post-response', { waitUntil: 'commit' });
    },
  };
}
