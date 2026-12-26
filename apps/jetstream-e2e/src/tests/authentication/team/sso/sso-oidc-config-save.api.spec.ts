import { prisma } from '@jetstream/api-config';
import { HTTP } from '@jetstream/shared/constants';
import { randomUUID } from 'crypto';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { expect, test } from '../../../../fixtures/fixtures';

// Fresh signup per test (mirrors team.spec.ts) so the fixture's admin owns the page session.
test.use({ storageState: { cookies: [], origins: [] } });

// Each spec binds its own mock IdP to a free port, so the two suites never collide.
// Set once the mock IdP is listening: it binds to a free port so a fixed one (5555/5556) can never
// collide with something else on the developer's machine (OrbStack held 5555 on one)
let ISSUER = '';

/**
 * Minimal mock IdP that serves only the OIDC discovery document. The config-save flow resolves and
 * snapshots the endpoints from discovery; it does not call token/jwks/userinfo at save time.
 */
async function startMockOidcServer(): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/.well-known/openid-configuration')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/auth`,
          token_endpoint: `${ISSUER}/token`,
          userinfo_endpoint: `${ISSUER}/userinfo`,
          jwks_uri: `${ISSUER}/jwks`,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  ISSUER = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return server;
}

test.describe('OIDC SSO configuration save', () => {
  let mockServer: Server;

  test.beforeAll(async () => {
    mockServer = await startMockOidcServer();
  });

  test.afterAll(() => {
    mockServer?.close();
  });

  test('derives OIDC endpoints from the issuer when the client omits them', async ({ page, teamCreationUtils1User: teamCreationUtils }) => {
    const { team } = teamCreationUtils;

    await test.step('Seed a verified domain (configuring SSO requires one)', async () => {
      await prisma.orm.public.DomainVerification.create({
        teamId: team.id,
        domain: `oidc-${randomUUID().slice(0, 8)}.test`,
        status: 'VERIFIED',
        verificationCode: `jetstream-verification=${randomUUID()}`,
        verifiedAt: new Date(),
      });
    });

    // The /api/teams routes enforce HMAC double-submit CSRF: echo the `jetstream-csrf` cookie set at
    // login back in the X-Csrf-Token header (the app's axios interceptor does this in the real client).
    // The /api/auth/csrf token is a separate legacy token and does NOT satisfy this middleware.
    const cookies = await page.context().cookies();
    const csrfToken = cookies.find(({ name }) => name.endsWith(HTTP.COOKIE.CSRF_SUFFIX))?.value ?? '';
    expect(csrfToken).toBeTruthy();

    await test.step('Save OIDC config with only the issuer + client credentials (no endpoints)', async () => {
      // Changing a team's SSO configuration requires a recent identity verification
      const stepUpResponse = await page.request.post('/api/me/profile/step-up/verify', {
        headers: { [HTTP.HEADERS.X_CSRF_TOKEN]: csrfToken },
        data: { purpose: 'MANAGE_TEAM_SSO', method: 'password', password: teamCreationUtils.adminUser.user.password },
      });
      expect(stepUpResponse.ok()).toBeTruthy();
      const { stepUpNonce } = (await stepUpResponse.json()).data;

      const response = await page.request.post(`/api/teams/${team.id}/sso/oidc/config`, {
        headers: { [HTTP.HEADERS.X_CSRF_TOKEN]: csrfToken },
        data: {
          stepUpNonce,
          name: 'Mock OIDC',
          issuer: ISSUER,
          clientId: 'client-id',
          clientSecret: 'client-secret',
          scopes: ['openid', 'email', 'profile'],
          attributeMapping: { email: 'email', userName: 'email', firstName: 'given_name', lastName: 'family_name' },
          // Intentionally NO authorizationEndpoint / tokenEndpoint / jwksUri — this is the exact
          // request shape that previously failed validation with a ZodError.
        },
      });

      expect(response.status()).toBe(200);
      const body = await response.json();
      // Secret is encrypted at rest and never returned to the client.
      expect(body?.data?.oidcConfiguration?.clientSecret).toBeNull();
    });

    await test.step('Server discovered and persisted the endpoints from the issuer', async () => {
      const stored = await prisma.orm.public.OidcConfiguration.where((configuration) =>
        configuration.loginConfiguration.some({ teamId: team.id }),
      ).firstOrThrow();
      expect(stored.authorizationEndpoint).toBe(`${ISSUER}/auth`);
      expect(stored.tokenEndpoint).toBe(`${ISSUER}/token`);
      expect(stored.jwksUri).toBe(`${ISSUER}/jwks`);
      expect(stored.userinfoEndpoint).toBe(`${ISSUER}/userinfo`);
    });
  });
});
