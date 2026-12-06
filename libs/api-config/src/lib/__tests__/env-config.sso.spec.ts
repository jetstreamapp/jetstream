import { afterEach, describe, expect, it, vi } from 'vitest';

// Nx loads the workspace environment before Vitest. Keep dotenv from restoring a value
// deliberately unset by a test when env-config is imported again.
vi.mock('dotenv', () => ({ config: vi.fn() }));

describe('SSO outbound policy and secure cookies', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { environment: undefined, publicUrl: 'https://public.example', serverUrl: undefined, localIdp: false, secureCookies: true },
    {
      environment: 'production',
      publicUrl: 'https://public.example',
      serverUrl: 'http://backend:3333',
      localIdp: false,
      secureCookies: true,
    },
    { environment: 'production', publicUrl: undefined, serverUrl: 'http://localhost:3333', localIdp: false, secureCookies: false },
    { environment: 'development', publicUrl: undefined, serverUrl: 'http://localhost:3333', localIdp: true, secureCookies: false },
  ])('derives policy for $environment, public URL $publicUrl and server URL $serverUrl', async (testCase) => {
    vi.stubEnv('ENVIRONMENT', testCase.environment);
    vi.stubEnv('NX_PUBLIC_SERVER_URL', testCase.publicUrl);
    vi.stubEnv('JETSTREAM_SERVER_URL', testCase.serverUrl);
    vi.stubEnv('CI', 'true');
    vi.stubEnv('E2E_ALLOW_LOCAL_SSO_IDP', undefined);
    vi.resetModules();
    const { ENV } = await import('../env-config');
    expect(ENV.ALLOW_LOCAL_SSO_IDP).toBe(testCase.localIdp);
    expect(ENV.USE_SECURE_COOKIES).toBe(testCase.secureCookies);
  });

  it.each([
    { publicUrl: 'http://localhost:3333', allow: true },
    { publicUrl: 'https://localhost:3333', allow: false },
    { publicUrl: 'http://public.example', allow: false },
    { publicUrl: 'https://public.example', allow: false },
  ])('limits the E2E opt-in to a local test server ($publicUrl)', async ({ publicUrl, allow }) => {
    vi.stubEnv('ENVIRONMENT', 'production');
    vi.stubEnv('NX_PUBLIC_SERVER_URL', publicUrl);
    // CI only bypasses assertProductionSecretsAreSafe; the opt-in does not depend on it.
    vi.stubEnv('CI', 'true');
    vi.stubEnv('E2E_ALLOW_LOCAL_SSO_IDP', 'true');
    vi.resetModules();
    const { ENV } = await import('../env-config');
    expect(ENV.ALLOW_LOCAL_SSO_IDP).toBe(allow);
  });
});
