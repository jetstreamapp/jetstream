/**
 * Focused unit tests for the pure helpers exported from team.controller.ts.
 *
 * - maskSsoSecrets is called from four separate send-sites (GET + 3 write endpoints);
 *   locking its behavior here prevents a future refactor from silently un-masking a
 *   new secret-bearing field that gets added to the SAML/OIDC config shapes.
 * - fetchSamlMetadata is the most complex new defensive code in the branch — it
 *   follows redirects manually with a per-hop SSRF check. These tests lock in:
 *     (a) the first hop's host is validated,
 *     (b) each redirect target is validated before the next fetch,
 *     (c) redirects to private IPs are rejected,
 *     (d) the hop cap throws,
 *     (e) missing Location header throws,
 *     (f) a successful terminal response (2xx/4xx) is returned unchanged.
 * - checkDomainVerification covers the DNS TXT + hosted-file domain ownership checks:
 *   host fallbacks (apex → _jetstream. for DNS, apex only for files), detection of
 *   non-matching Jetstream values (drives the clearer user-facing error message), and
 *   resilience to DNS/fetch failures.
 * - The access profile handlers (create/update/delete routes, plus the admin-only gate on assigning a
 *   profile when inviting, resending an invitation or updating a member) are driven through their
 *   route definitions with the team service mocked, to lock in what reaches the service and the audit log.
 */
import { encryptSecret, isAllowedIdpUrl, oidcService, samlService } from '@jetstream/auth/server';
import { OidcConfigurationRequestSchema } from '@jetstream/auth/types';
import { HTTP } from '@jetstream/shared/constants';
import { Mock, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotAllowedError, UserFacingError } from '../../utils/error-handler';
import { checkDomainVerification, fetchSamlMetadata, maskSsoSecrets, readSamlMetadataResponse, routeDefinition } from '../team.controller';

const assertDomainResolvesToPublicIpMock = vi.hoisted(() => vi.fn());
// fetchSamlMetadata and checkDomainVerification's file fallback fetch each hop via
// fetchWithPinnedPublicIp, which resolves+validates the host is public and pins the connection to
// that IP using undici's own fetch. Mocked here so tests drive responses (and rejections) at that seam.
const fetchWithPinnedPublicIpMock = vi.hoisted(() => vi.fn());
// checkDomainVerification resolves TXT records via `dns/promises` — mocked so tests control DNS answers.
const resolveTxtMock = vi.hoisted(() => vi.fn());
// The service, db and audit seams the access profile route handlers call
const routeMocks = vi.hoisted(() => ({
  sendJson: vi.fn(),
  createTeamAuditLog: vi.fn(),
  findTeamInvitationById: vi.fn(),
  canRunningUserUpdateTargetUserOrThrow: vi.fn(),
  updateTeamMember: vi.fn(),
  acceptTeamInvitation: vi.fn(),
  verifyTeamInvitation: vi.fn(),
  createInvitation: vi.fn(),
  resendInvitation: vi.fn(),
  createAccessProfile: vi.fn(),
  updateAccessProfile: vi.fn(),
  deleteAccessProfile: vi.fn(),
  hasVerifiedDomain: vi.fn(),
  createOrUpdateSamlConfiguration: vi.fn(),
  findMemberRoleAndStatus: vi.fn(),
  updateTeamMemberStatusAndRole: vi.fn(),
  saveDomainVerification: vi.fn(),
  getSsoConfiguration: vi.fn(),
  createOrUpdateOidcConfiguration: vi.fn(),
  deleteSamlConfiguration: vi.fn(),
  deleteOidcConfiguration: vi.fn(),
  updateSsoSettings: vi.fn(),
  revokeSessionThatViolateLoginConfiguration: vi.fn(),
  getTeamAuditLogsForExport: vi.fn(),
  findEntitlements: vi.fn(),
}));

// Mock the transitive import chain of team.controller.ts down to the minimum needed
// to load the module. The pure helpers never touch the DB/service layer; the route handler
// tests only reach the functions in routeMocks. vitest hoists these vi.mock
// calls before the imports above at runtime, so the load-order is correct.
// Holder so the mocked getLogger() can be pointed at warnMock for checkDomainVerification's
// warning assertions. Defaults to a no-op logger for every other test.
const loggerHolder = vi.hoisted(() => ({
  current: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as Record<string, ReturnType<typeof vi.fn>>,
}));

// Mutable so individual tests can flip the local-IdP policy; reset in the test that changes it.
const envMock = vi.hoisted(() => ({
  JETSTREAM_SERVER_URL: 'https://server.test',
  USE_SECURE_COOKIES: false,
  ALLOW_LOCAL_SSO_IDP: false,
  JETSTREAM_SAML_ACS_PATH_PREFIX: '/api/auth/sso/saml',
  SFDX_INSTALLATION_PASSWORD: null as string | null,
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: envMock,
  getExceptionLog: (error: unknown) => ({ error: error instanceof Error ? error.message : error }),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  getLogger: () => loggerHolder.current,
  errorTracker: { error: vi.fn(), warn: vi.fn() },
  prisma: {},
  rollbarServer: { error: vi.fn(), warn: vi.fn() },
}));
vi.mock('@jetstream/audit-logs', () => ({
  AuditLogAction: {
    TEAM_INVITATION_CREATED: 'TEAM_INVITATION_CREATED',
    TEAM_INVITATION_ACCEPTED: 'TEAM_INVITATION_ACCEPTED',
    TEAM_INVITATION_RESENT: 'TEAM_INVITATION_RESENT',
    TEAM_MEMBER_ROLE_UPDATED: 'TEAM_MEMBER_ROLE_UPDATED',
    TEAM_MEMBER_ACCESS_PROFILE_UPDATED: 'TEAM_MEMBER_ACCESS_PROFILE_UPDATED',
    TEAM_ACCESS_PROFILE_CREATED: 'TEAM_ACCESS_PROFILE_CREATED',
    TEAM_ACCESS_PROFILE_UPDATED: 'TEAM_ACCESS_PROFILE_UPDATED',
    TEAM_ACCESS_PROFILE_DELETED: 'TEAM_ACCESS_PROFILE_DELETED',
    SSO_SAML_CONFIG_CREATED: 'SSO_SAML_CONFIG_CREATED',
    SSO_OIDC_CONFIG_CREATED: 'SSO_OIDC_CONFIG_CREATED',
    SSO_OIDC_CONFIG_UPDATED: 'SSO_OIDC_CONFIG_UPDATED',
    SSO_SAML_CONFIG_DELETED: 'SSO_SAML_CONFIG_DELETED',
    SSO_OIDC_CONFIG_DELETED: 'SSO_OIDC_CONFIG_DELETED',
    SSO_SETTINGS_UPDATED: 'SSO_SETTINGS_UPDATED',
    TEAM_MEMBER_STATUS_UPDATED: 'TEAM_MEMBER_STATUS_UPDATED',
    DOMAIN_VERIFICATION_ADDED: 'DOMAIN_VERIFICATION_ADDED',
    CANVAS_INSTALLATION_KEY_VIEWED: 'CANVAS_INSTALLATION_KEY_VIEWED',
  },
  AuditLogResource: {
    TEAM_MEMBER: 'team_member',
    TEAM_INVITATION: 'team_invitation',
    TEAM_ACCESS_PROFILE: 'team_access_profile',
    TEAM_SSO_CONFIG: 'sso_config',
    TEAM_LOGIN_CONFIG: 'team_login_config',
    TEAM_DOMAIN_VERIFICATION: 'domain_verification',
    SALESFORCE_CANVAS_ORG: 'salesforce_canvas_org',
  },
  createTeamAuditLog: routeMocks.createTeamAuditLog,
}));
vi.mock('@jetstream/auth/server', () => ({
  getApiAddressFromReq: vi.fn(() => '127.0.0.1'),
  encryptSecret: vi.fn(),
  StepUpAuthRequiredError: class StepUpAuthRequiredError extends Error {},
  // The real policy (https, or http for local identity providers) is covered by sso-url.util.spec; the handler
  // tests only need the scheme to matter
  isAllowedIdpUrl: vi.fn((url?: string | null) => typeof url === 'string' && url.startsWith('https://')),
  oidcService: { getDiscoveredConfigForSaving: vi.fn() },
  samlService: { parseIdpMetadata: vi.fn() },
  refreshSessionUser: vi.fn(),
  getCookieConfig: vi.fn(() => ({ redirectUrl: { name: 'rd', options: {} } })),
  getTeamUserSessions: vi.fn(),
  revokeTeamUserSession: vi.fn(),
  getTeamUserActivity: vi.fn(),
}));
vi.mock('@jetstream/auth/types', () => ({
  OidcConfigurationRequestSchema: { parse: vi.fn() },
  SAML_METADATA_MAX_LENGTH: 1_000_000,
  // Pass-through, so the SAML handler tests receive the body they send (schema validation is covered in auth/types)
  SamlConfigurationRequestSchema: { parse: vi.fn((value: unknown) => value) },
}));
vi.mock('@jetstream/shared/node-utils', async (importOriginal) => ({
  // Only the network calls are replaced: the size cap on what they return is the real reader
  ...((await importOriginal()) as object),
  assertDomainResolvesToPublicIp: assertDomainResolvesToPublicIpMock,
  fetchWithPinnedPublicIp: fetchWithPinnedPublicIpMock,
}));
vi.mock('dns/promises', () => ({ resolveTxt: resolveTxtMock }));
vi.mock('@jetstream/prisma', () => ({
  isPrismaError: () => false,
  Prisma: { PrismaClientKnownRequestError: class extends Error {} },
}));
vi.mock('../../db/team.db', () => ({
  findEntitlements: routeMocks.findEntitlements,
  findTeamInvitationById: routeMocks.findTeamInvitationById,
  hasVerifiedDomain: routeMocks.hasVerifiedDomain,
  createOrUpdateSamlConfiguration: routeMocks.createOrUpdateSamlConfiguration,
  findMemberRoleAndStatus: routeMocks.findMemberRoleAndStatus,
  saveDomainVerification: routeMocks.saveDomainVerification,
  getSsoConfiguration: routeMocks.getSsoConfiguration,
  createOrUpdateOidcConfiguration: routeMocks.createOrUpdateOidcConfiguration,
  deleteSamlConfiguration: routeMocks.deleteSamlConfiguration,
  deleteOidcConfiguration: routeMocks.deleteOidcConfiguration,
  updateSsoSettings: routeMocks.updateSsoSettings,
  revokeSessionThatViolateLoginConfiguration: routeMocks.revokeSessionThatViolateLoginConfiguration,
}));
vi.mock('../../services/team.service', () => ({
  canRunningUserUpdateTargetUserOrThrow: routeMocks.canRunningUserUpdateTargetUserOrThrow,
  updateTeamMember: routeMocks.updateTeamMember,
  updateTeamMemberStatusAndRole: routeMocks.updateTeamMemberStatusAndRole,
  acceptTeamInvitation: routeMocks.acceptTeamInvitation,
  verifyTeamInvitation: routeMocks.verifyTeamInvitation,
  createInvitation: routeMocks.createInvitation,
  resendInvitation: routeMocks.resendInvitation,
  createAccessProfile: routeMocks.createAccessProfile,
  updateAccessProfile: routeMocks.updateAccessProfile,
  deleteAccessProfile: routeMocks.deleteAccessProfile,
  getTeamAuditLogsForExport: routeMocks.getTeamAuditLogsForExport,
}));
vi.mock('../../utils/response.handlers', () => ({ sendJson: routeMocks.sendJson }));

describe('maskSsoSecrets', () => {
  it('masks spPrivateKey on SAML configuration while preserving non-secret fields', () => {
    const input = {
      id: 'team-1',
      samlConfiguration: {
        id: 'saml-1',
        idpEntityId: 'https://idp.test',
        idpSsoUrl: 'https://idp.test/sso',
        idpCertificate: 'CERT-DATA',
        spPrivateKey: 'ENCRYPTED-PRIVATE-KEY',
        spCertificate: 'SP-CERT',
      },
    } as any;

    const output = maskSsoSecrets(input);

    expect(output.samlConfiguration?.spPrivateKey).toBeNull();
    expect(output.samlConfiguration?.idpEntityId).toBe('https://idp.test');
    expect(output.samlConfiguration?.idpCertificate).toBe('CERT-DATA');
    expect(output.samlConfiguration?.spCertificate).toBe('SP-CERT');
  });

  it('masks clientSecret on OIDC configuration while preserving non-secret fields', () => {
    const input = {
      oidcConfiguration: {
        id: 'oidc-1',
        issuer: 'https://issuer.test',
        clientId: 'client-abc',
        clientSecret: 'ENCRYPTED-CLIENT-SECRET',
      },
    } as any;

    const output = maskSsoSecrets(input);

    expect(output.oidcConfiguration?.clientSecret).toBeNull();
    expect(output.oidcConfiguration?.issuer).toBe('https://issuer.test');
    expect(output.oidcConfiguration?.clientId).toBe('client-abc');
  });

  it('masks both SAML and OIDC secrets when both are configured', () => {
    const input = {
      samlConfiguration: { spPrivateKey: 'SAML-PK' },
      oidcConfiguration: { clientSecret: 'OIDC-CS' },
    } as any;

    const output = maskSsoSecrets(input);

    expect(output.samlConfiguration?.spPrivateKey).toBeNull();
    expect(output.oidcConfiguration?.clientSecret).toBeNull();
  });

  it('does not mutate the original config object (returns a new top-level object)', () => {
    const original: { samlConfiguration: { spPrivateKey: string | null } | null } = {
      samlConfiguration: { spPrivateKey: 'SECRET' },
    };

    maskSsoSecrets(original);

    expect(original.samlConfiguration?.spPrivateKey).toBe('SECRET');
  });

  it('passes through configs without SAML or OIDC populated', () => {
    const input = { samlConfiguration: null, oidcConfiguration: null } as any;
    const output = maskSsoSecrets(input);
    expect(output.samlConfiguration).toBeNull();
    expect(output.oidcConfiguration).toBeNull();
  });
});

describe('fetchSamlMetadata', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    assertDomainResolvesToPublicIpMock.mockReset();
    assertDomainResolvesToPublicIpMock.mockResolvedValue(undefined);
    fetchWithPinnedPublicIpMock.mockReset();
    // Global fetch is only exercised on the local development case below.
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the response when the initial URL resolves without redirects', async () => {
    const body = '<EntityDescriptor/>';
    fetchWithPinnedPublicIpMock.mockResolvedValueOnce(new Response(body, { status: 200 }));

    const response = await fetchSamlMetadata('https://idp.okta.com/metadata');
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toBe(body);
    expect(fetchWithPinnedPublicIpMock).toHaveBeenCalledTimes(1);
    expect(fetchWithPinnedPublicIpMock).toHaveBeenCalledWith(
      'https://idp.okta.com/metadata',
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it('follows a 302 redirect and pins the new host before fetching again', async () => {
    fetchWithPinnedPublicIpMock
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://regional.okta.com/metadata' } }))
      .mockResolvedValueOnce(new Response('<EntityDescriptor/>', { status: 200 }));

    const response = await fetchSamlMetadata('https://idp.okta.com/metadata');

    expect(response.status).toBe(200);
    expect(fetchWithPinnedPublicIpMock).toHaveBeenCalledTimes(2);
    expect(fetchWithPinnedPublicIpMock.mock.calls[0][0]).toBe('https://idp.okta.com/metadata');
    expect(fetchWithPinnedPublicIpMock.mock.calls[1][0]).toBe('https://regional.okta.com/metadata');
  });

  it('rejects a redirect to a host that resolves to a private IP', async () => {
    // The pin+validate happens inside fetchWithPinnedPublicIp, so a private redirect target
    // surfaces as a rejection from the second hop's fetch.
    fetchWithPinnedPublicIpMock
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: 'https://internal.lan/metadata' } }))
      .mockRejectedValueOnce(new Error('Hostname resolves to a private or reserved IP address'));

    await expect(fetchSamlMetadata('https://idp.okta.com/metadata')).rejects.toThrow(/private or reserved/i);
    expect(fetchWithPinnedPublicIpMock).toHaveBeenCalledTimes(2);
  });

  it('explains that the server could not be reached when the connection fails', async () => {
    fetchWithPinnedPublicIpMock.mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }));

    await expect(fetchSamlMetadata('https://idp.okta.com/metadata')).rejects.toThrow(/server could not be reached/);
  });

  it('resolves a relative Location header against the current URL', async () => {
    fetchWithPinnedPublicIpMock
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: '/metadata/v2' } }))
      .mockResolvedValueOnce(new Response('<EntityDescriptor/>', { status: 200 }));

    const response = await fetchSamlMetadata('https://idp.okta.com/metadata');

    expect(response.status).toBe(200);
    expect(fetchWithPinnedPublicIpMock.mock.calls[1][0]).toBe('https://idp.okta.com/metadata/v2');
  });

  it('throws when a redirect response is missing a Location header', async () => {
    fetchWithPinnedPublicIpMock.mockResolvedValueOnce(new Response(null, { status: 302 }));

    await expect(fetchSamlMetadata('https://idp.okta.com/metadata')).rejects.toThrow(/missing Location header/);
  });

  it('throws when the redirect chain exceeds the hop cap', async () => {
    // MAX_REDIRECTS is 5 in the implementation — supply 6 consecutive redirects so the cap fires.
    for (let i = 0; i < 6; i++) {
      fetchWithPinnedPublicIpMock.mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: `https://hop${i + 1}.test/` } }),
      );
    }
    fetchWithPinnedPublicIpMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://never.test/' } }));

    await expect(fetchSamlMetadata('https://hop0.test/')).rejects.toThrow(/exceeded maximum redirect hops/);
  });

  it('returns non-redirect non-2xx responses to the caller (e.g. a 404 surfaces unchanged)', async () => {
    fetchWithPinnedPublicIpMock.mockResolvedValueOnce(new Response('not found', { status: 404 }));

    const response = await fetchSamlMetadata('https://idp.okta.com/metadata');
    expect(response.status).toBe(404);
  });

  it('rejects an HTTPS to HTTP redirect before sending the next request', async () => {
    fetchWithPinnedPublicIpMock.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'http://idp.example/plain' } }),
    );
    await expect(fetchSamlMetadata('https://idp.example/metadata')).rejects.toThrow(/must use HTTPS/);
    expect(fetchWithPinnedPublicIpMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses global fetch for the local development IdP', async () => {
    envMock.ALLOW_LOCAL_SSO_IDP = true;
    try {
      fetchMock.mockResolvedValueOnce(new Response('<EntityDescriptor/>', { status: 200 }));
      vi.mocked(isAllowedIdpUrl).mockReturnValueOnce(true);
      const response = await fetchSamlMetadata('http://localhost:4000/api/saml/metadata');

      expect(response.status).toBe(200);
      expect(fetchWithPinnedPublicIpMock).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      envMock.ALLOW_LOCAL_SSO_IDP = false;
    }
  });
});

describe('readSamlMetadataResponse', () => {
  const METADATA_MAX_LENGTH = 1_000_000;

  function streamingResponse(chunks: Uint8Array[]) {
    let pulledChunks = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulledChunks < chunks.length) {
          controller.enqueue(chunks[pulledChunks++]);
        } else {
          controller.close();
        }
      },
    });
    return { response: new Response(stream), getPulledChunks: () => pulledChunks };
  }

  it('returns the document text', async () => {
    await expect(readSamlMetadataResponse(new Response('<EntityDescriptor/>'))).resolves.toBe('<EntityDescriptor/>');
  });

  it('rejects a response that declares a body over the limit without reading it', async () => {
    const response = new Response('<EntityDescriptor/>', { headers: { 'content-length': String(METADATA_MAX_LENGTH + 1) } });
    await expect(readSamlMetadataResponse(response)).rejects.toThrow(/too large/);
  });

  it('stops reading once a body without a declared length passes the limit', async () => {
    const chunk = new Uint8Array(400_000);
    const { response, getPulledChunks } = streamingResponse(Array.from({ length: 10 }, () => chunk));

    await expect(readSamlMetadataResponse(response)).rejects.toThrow(/too large/);
    expect(getPulledChunks()).toBeLessThan(10);
  });
});

describe('checkDomainVerification', () => {
  const DOMAIN = 'example.com';
  const CODE = 'jetstream-verification=abc123';
  let warnMock: Mock<(obj: Record<string, unknown>, msg: string) => void>;

  beforeEach(() => {
    resolveTxtMock.mockReset();
    fetchWithPinnedPublicIpMock.mockReset();
    warnMock = vi.fn<(obj: Record<string, unknown>, msg: string) => void>();
    // checkDomainVerification now logs via getLogger(); point its warn at warnMock for assertions.
    loggerHolder.current = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: warnMock, error: vi.fn() };
  });

  it('verifies via a DNS TXT record on the apex domain without checking files', async () => {
    resolveTxtMock.mockResolvedValueOnce([[CODE]]);

    const result = await checkDomainVerification(DOMAIN, CODE);

    expect(result).toEqual({ verified: true, verificationMethod: 'dns', foundNonMatchingValue: false });
    expect(resolveTxtMock).toHaveBeenCalledTimes(1);
    expect(resolveTxtMock).toHaveBeenCalledWith('example.com');
    expect(fetchWithPinnedPublicIpMock).not.toHaveBeenCalled();
  });

  it('verifies via the _jetstream. subdomain when the apex has no matching record', async () => {
    resolveTxtMock.mockResolvedValueOnce([['v=spf1 include:_spf.google.com ~all']]).mockResolvedValueOnce([[CODE]]);

    const result = await checkDomainVerification(DOMAIN, CODE);

    expect(result).toEqual({ verified: true, verificationMethod: 'dns', foundNonMatchingValue: false });
    expect(resolveTxtMock).toHaveBeenNthCalledWith(2, '_jetstream.example.com');
    expect(fetchWithPinnedPublicIpMock).not.toHaveBeenCalled();
  });

  it('does not report a mismatch when a stale apex record coexists with a matching _jetstream. record', async () => {
    resolveTxtMock.mockResolvedValueOnce([['jetstream-verification=stale']]).mockResolvedValueOnce([[CODE]]);

    const result = await checkDomainVerification(DOMAIN, CODE);

    expect(result).toEqual({ verified: true, verificationMethod: 'dns', foundNonMatchingValue: false });
    expect(fetchWithPinnedPublicIpMock).not.toHaveBeenCalled();
  });

  it('flags foundNonMatchingValue when a Jetstream TXT record exists with a different code', async () => {
    resolveTxtMock.mockResolvedValue([['jetstream-verification=stale']]);
    fetchWithPinnedPublicIpMock.mockImplementation(async () => new Response('not found', { status: 404 }));

    const result = await checkDomainVerification(DOMAIN, CODE);

    expect(result).toEqual({ verified: false, verificationMethod: null, foundNonMatchingValue: true });
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({ dnsHost: 'example.com' }),
      'DNS TXT verification record found but value did not match',
    );
  });

  it('does not flag unrelated TXT records (e.g. SPF) as non-matching Jetstream values', async () => {
    resolveTxtMock.mockResolvedValue([['v=spf1 include:_spf.google.com ~all']]);
    fetchWithPinnedPublicIpMock.mockImplementation(async () => new Response('not found', { status: 404 }));

    const result = await checkDomainVerification(DOMAIN, CODE);

    expect(result).toEqual({ verified: false, verificationMethod: null, foundNonMatchingValue: false });
  });

  it('falls back to the apex file URL when DNS lookups fail, pinning the fetch to a validated IP', async () => {
    resolveTxtMock.mockRejectedValue(new Error('queryTxt ENOTFOUND example.com'));
    // Trailing newline exercises the trim before comparison.
    fetchWithPinnedPublicIpMock.mockResolvedValueOnce(new Response(`${CODE}\n`, { status: 200 }));

    const result = await checkDomainVerification(DOMAIN, CODE);

    expect(result).toEqual({ verified: true, verificationMethod: 'file', foundNonMatchingValue: false });
    expect(fetchWithPinnedPublicIpMock).toHaveBeenCalledTimes(1);
    expect(fetchWithPinnedPublicIpMock.mock.calls[0][0]).toBe('https://example.com/.well-known/jetstream-verification.txt');
    expect(fetchWithPinnedPublicIpMock.mock.calls[0][1].redirect).toBe('manual');
  });

  it('does not accept a verification file hosted on the www. host', async () => {
    resolveTxtMock.mockRejectedValue(new Error('queryTxt ENOTFOUND example.com'));
    fetchWithPinnedPublicIpMock.mockImplementation(async (url: string) =>
      url.startsWith('https://www.') ? new Response(CODE, { status: 200 }) : new Response('not found', { status: 404 }),
    );

    const result = await checkDomainVerification(DOMAIN, CODE);

    expect(result).toEqual({ verified: false, verificationMethod: null, foundNonMatchingValue: false });
    expect(fetchWithPinnedPublicIpMock).toHaveBeenCalledTimes(1);
    expect(fetchWithPinnedPublicIpMock.mock.calls[0][0]).toBe('https://example.com/.well-known/jetstream-verification.txt');
  });

  it('only fetches the stored host when the domain itself starts with www.', async () => {
    resolveTxtMock.mockResolvedValue([]);
    fetchWithPinnedPublicIpMock.mockImplementation(async () => new Response('not found', { status: 404 }));

    const result = await checkDomainVerification('www.example.com', CODE);

    expect(result).toEqual({ verified: false, verificationMethod: null, foundNonMatchingValue: false });
    expect(fetchWithPinnedPublicIpMock).toHaveBeenCalledTimes(1);
    expect(fetchWithPinnedPublicIpMock.mock.calls[0][0]).toBe('https://www.example.com/.well-known/jetstream-verification.txt');
  });

  it('flags foundNonMatchingValue when the hosted file contains a different Jetstream code', async () => {
    resolveTxtMock.mockResolvedValue([]);
    fetchWithPinnedPublicIpMock.mockImplementation(async () => new Response('jetstream-verification=stale', { status: 200 }));

    const result = await checkDomainVerification(DOMAIN, CODE);

    expect(result).toEqual({ verified: false, verificationMethod: null, foundNonMatchingValue: true });
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({ fileUrl: 'https://example.com/.well-known/jetstream-verification.txt' }),
      'Verification file found but contents did not match',
    );
  });

  it('returns not-verified with no flags when nothing is found via DNS or files', async () => {
    resolveTxtMock.mockResolvedValue([]);
    fetchWithPinnedPublicIpMock.mockImplementation(async () => new Response('<html>404</html>', { status: 404 }));

    const result = await checkDomainVerification(DOMAIN, CODE);

    expect(result).toEqual({ verified: false, verificationMethod: null, foundNonMatchingValue: false });
    // Both DNS hosts and the apex file host are tried before giving up.
    expect(resolveTxtMock).toHaveBeenCalledTimes(2);
    expect(fetchWithPinnedPublicIpMock).toHaveBeenCalledTimes(1);
  });

  it('survives file fetch rejections (e.g. SSRF validation failure) without throwing', async () => {
    resolveTxtMock.mockResolvedValue([]);
    fetchWithPinnedPublicIpMock.mockRejectedValue(new Error('Hostname resolves to a private or reserved IP address'));

    const result = await checkDomainVerification(DOMAIN, CODE);

    expect(result).toEqual({ verified: false, verificationMethod: null, foundNonMatchingValue: false });
    expect(fetchWithPinnedPublicIpMock).toHaveBeenCalled();
  });

  it('accepts a verification file right at the 4 KB cap', async () => {
    resolveTxtMock.mockResolvedValue([]);
    fetchWithPinnedPublicIpMock.mockResolvedValueOnce(new Response(CODE.padEnd(4096, '\n'), { status: 200 }));

    const result = await checkDomainVerification(DOMAIN, CODE);

    expect(result).toEqual({ verified: true, verificationMethod: 'file', foundNonMatchingValue: false });
  });

  it('refuses a verification file that declares more than 4 KB, even one that would otherwise match', async () => {
    resolveTxtMock.mockResolvedValue([]);
    // Whitespace padding, so without the cap the trimmed body equals the code
    fetchWithPinnedPublicIpMock.mockResolvedValueOnce(
      new Response(CODE.padEnd(4097, '\n'), { status: 200, headers: { 'content-length': '4097' } }),
    );

    const result = await checkDomainVerification(DOMAIN, CODE);

    expect(result).toEqual({ verified: false, verificationMethod: null, foundNonMatchingValue: false });
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Verification file is too large' }),
      'File verification fetch failed',
    );
  });

  it('stops reading a streamed verification file once it passes 4 KB instead of buffering it', async () => {
    resolveTxtMock.mockResolvedValue([]);
    const chunk = new TextEncoder().encode(CODE.padEnd(1024, '\n'));
    let pulledChunks = 0;
    const endlessBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks++;
        controller.enqueue(chunk);
      },
    });
    fetchWithPinnedPublicIpMock.mockResolvedValueOnce(new Response(endlessBody, { status: 200 }));

    const result = await checkDomainVerification(DOMAIN, CODE);

    expect(result).toEqual({ verified: false, verificationMethod: null, foundNonMatchingValue: false });
    expect(pulledChunks).toBeLessThan(20);
  });
});

const TEAM_ID = '4d2c1b0a-9f8e-4d7c-8b6a-5f4e3d2c1b0a';
const RUNNING_USER_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const TARGET_USER_ID = '9e8d7c6b-5a4f-4e3d-9c2b-1a0f9e8d7c6b';
const INVITATION_ID = '2f3e4d5c-6b7a-4980-a1b2-c3d4e5f6a7b8';
const ACCESS_PROFILE_ID = '6b1f8d4e-2c3a-4e5f-9a7b-1c2d3e4f5a6b';
const OTHER_ACCESS_PROFILE_ID = '0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a';
const INVITEE_EMAIL = 'invitee@example.com';

type TeamRouteName =
  | 'verifyInvitation'
  | 'acceptInvitation'
  | 'createInvitation'
  | 'resendInvitation'
  | 'updateTeamMember'
  | 'createAccessProfile'
  | 'updateAccessProfile'
  | 'deleteAccessProfile'
  | 'createOrUpdateSamlConfig'
  | 'createOrUpdateOidcConfig'
  | 'parseSamlMetadata'
  | 'deleteSamlConfig'
  | 'deleteOidcConfig'
  | 'updateTeamMemberStatusAndRole'
  | 'saveDomainVerification'
  | 'updateSsoSettings';

/** Runs a team route handler the way express would after the team role middleware has passed */
async function invokeTeamRoute(
  routeName: TeamRouteName,
  {
    role = 'ADMIN',
    params = {},
    body = {},
    query = {},
    session = {},
  }: {
    role?: string;
    params?: Record<string, string>;
    body?: unknown;
    query?: Record<string, string>;
    session?: Record<string, unknown>;
  } = {},
) {
  const req = {
    params: { teamId: TEAM_ID, ...params },
    body,
    query,
    ip: '127.0.0.1',
    headers: { 'user-agent': 'vitest' },
    get: () => undefined,
    session: { user: { id: RUNNING_USER_ID, teamMembership: { teamId: TEAM_ID, role, status: 'ACTIVE' } }, ...session },
  };
  const res = { locals: { requestId: 'req-1' } };
  const next = vi.fn();
  await routeDefinition[routeName].controllerFn()(req as never, res as never, next);
  return { res, next };
}

function expectForbidden(next: Mock) {
  expect(next).toHaveBeenCalledTimes(1);
  const [error] = next.mock.calls[0];
  expect(error).toBeInstanceOf(NotAllowedError);
  expect(error.status).toBe(403);
  // Distinguishes the profile gate from the role checks that run before it
  expect(error.message).toBe('Only administrators can assign access profiles');
}

function findAuditLogEntry(action: string) {
  return routeMocks.createTeamAuditLog.mock.calls.map(([entry]) => entry).find((entry) => entry.action === action);
}

function makeTeam() {
  return {
    id: TEAM_ID,
    members: [{ userId: TARGET_USER_ID, role: 'MEMBER', status: 'ACTIVE' }],
    accessProfiles: [
      { id: ACCESS_PROFILE_ID, name: 'Read only' },
      { id: OTHER_ACCESS_PROFILE_ID, name: 'Data loaders' },
    ],
  };
}

function makeAccessProfile(overrides: Record<string, unknown> = {}) {
  return {
    id: ACCESS_PROFILE_ID,
    name: 'Read only',
    description: null,
    policy: { v: 1, tools: ['query'], operations: [], surfaces: [] },
    isDefault: false,
    version: 1,
    memberCount: 0,
    invitationCount: 0,
    ...overrides,
  };
}

const ACCESS_PROFILE_REQUEST = { name: 'Read only', policy: { tools: ['query'], operations: [], surfaces: [] } };

describe('assigning an access profile is limited to admins', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routeMocks.canRunningUserUpdateTargetUserOrThrow.mockResolvedValue(undefined);
    routeMocks.findTeamInvitationById.mockResolvedValue({
      id: INVITATION_ID,
      email: INVITEE_EMAIL,
      role: 'MEMBER',
      accessProfileId: null,
      expiresAt: new Date(),
      lastSentAt: new Date(),
    });
    routeMocks.createInvitation.mockResolvedValue({
      invitations: [],
      createdInvitation: { id: INVITATION_ID, email: INVITEE_EMAIL, role: 'MEMBER', accessProfileId: null, expiresAt: new Date() },
    });
    routeMocks.resendInvitation.mockResolvedValue({
      invitations: [],
      updatedInvitation: { id: INVITATION_ID, email: INVITEE_EMAIL, role: 'MEMBER', accessProfileId: null, previousAccessProfileId: null },
    });
    routeMocks.updateTeamMember.mockResolvedValue({
      team: makeTeam(),
      previousMember: { role: 'MEMBER', accessProfileId: null, email: 'member@example.com' },
    });
  });

  const assignments: [string, string | null][] = [
    ['a profile', ACCESS_PROFILE_ID],
    ['full access (null)', null],
  ];

  describe('invite', () => {
    it.each(assignments)('refuses a BILLING caller who assigns %s', async (_label, accessProfileId) => {
      const { next } = await invokeTeamRoute('createInvitation', {
        role: 'BILLING',
        body: { email: INVITEE_EMAIL, role: 'MEMBER', accessProfileId },
      });

      expectForbidden(next);
      expect(routeMocks.createInvitation).not.toHaveBeenCalled();
    });

    it('lets a BILLING caller invite without choosing a profile, so the team default applies', async () => {
      const { next } = await invokeTeamRoute('createInvitation', { role: 'BILLING', body: { email: INVITEE_EMAIL, role: 'MEMBER' } });

      expect(next).not.toHaveBeenCalled();
      expect(routeMocks.createInvitation).toHaveBeenCalledWith({
        runningUserId: RUNNING_USER_ID,
        teamId: TEAM_ID,
        request: { email: INVITEE_EMAIL, role: 'MEMBER' },
      });
    });

    it('lets an ADMIN assign a profile', async () => {
      const { next } = await invokeTeamRoute('createInvitation', {
        role: 'ADMIN',
        body: { email: INVITEE_EMAIL, role: 'MEMBER', accessProfileId: ACCESS_PROFILE_ID },
      });

      expect(next).not.toHaveBeenCalled();
      expect(routeMocks.createInvitation).toHaveBeenCalledWith(
        expect.objectContaining({ request: { email: INVITEE_EMAIL, role: 'MEMBER', accessProfileId: ACCESS_PROFILE_ID } }),
      );
    });
  });

  describe('resend or update invitation', () => {
    it.each(assignments)('refuses a BILLING caller who assigns %s', async (_label, accessProfileId) => {
      const { next } = await invokeTeamRoute('resendInvitation', {
        role: 'BILLING',
        params: { id: INVITATION_ID },
        body: { accessProfileId },
      });

      expectForbidden(next);
      expect(routeMocks.resendInvitation).not.toHaveBeenCalled();
    });

    it('lets a BILLING caller resend without touching the profile', async () => {
      const { next } = await invokeTeamRoute('resendInvitation', { role: 'BILLING', params: { id: INVITATION_ID }, body: {} });

      expect(next).not.toHaveBeenCalled();
      expect(routeMocks.resendInvitation).toHaveBeenCalledWith({
        runningUserId: RUNNING_USER_ID,
        teamId: TEAM_ID,
        invitationId: INVITATION_ID,
        recipientEmail: INVITEE_EMAIL,
        expectedRole: 'MEMBER',
        request: {},
      });
    });

    it('records the previous and new profile in the audit entry when an ADMIN changes it', async () => {
      routeMocks.resendInvitation.mockResolvedValue({
        invitations: [],
        updatedInvitation: {
          id: INVITATION_ID,
          email: INVITEE_EMAIL,
          role: 'MEMBER',
          accessProfileId: ACCESS_PROFILE_ID,
          previousAccessProfileId: OTHER_ACCESS_PROFILE_ID,
        },
      });

      const { next } = await invokeTeamRoute('resendInvitation', {
        role: 'ADMIN',
        params: { id: INVITATION_ID },
        body: { accessProfileId: ACCESS_PROFILE_ID },
      });

      expect(next).not.toHaveBeenCalled();
      expect(findAuditLogEntry('TEAM_INVITATION_RESENT')?.metadata).toEqual({
        inviteeEmail: INVITEE_EMAIL,
        role: 'MEMBER',
        previousAccessProfileId: OTHER_ACCESS_PROFILE_ID,
        accessProfileId: ACCESS_PROFILE_ID,
      });
    });
  });

  describe('invitation email that could not be sent', () => {
    const invitation = { id: INVITATION_ID, email: INVITEE_EMAIL, role: 'MEMBER', accessProfileId: null };

    it.each([
      {
        route: 'createInvitation' as const,
        auditAction: 'TEAM_INVITATION_CREATED',
        params: {} as Record<string, string>,
        result: { createdInvitation: { ...invitation, expiresAt: new Date() } },
      },
      {
        route: 'resendInvitation' as const,
        auditAction: 'TEAM_INVITATION_RESENT',
        params: { id: INVITATION_ID },
        result: { updatedInvitation: { ...invitation, previousAccessProfileId: null } },
      },
    ])('audits the saved invitation and reports the failure from $route', async ({ route, auditAction, params, result }) => {
      routeMocks[route].mockResolvedValue({ invitations: [], emailFailed: true, ...result });

      const { next } = await invokeTeamRoute(route, { role: 'ADMIN', params, body: { email: INVITEE_EMAIL, role: 'MEMBER' } });

      expect(findAuditLogEntry(auditAction)?.metadata).toEqual(expect.objectContaining({ emailFailed: true }));
      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0].message).toContain('the email could not be sent');
    });
  });

  describe('update member', () => {
    it.each(assignments)('refuses a BILLING caller who assigns %s', async (_label, accessProfileId) => {
      const { next } = await invokeTeamRoute('updateTeamMember', {
        role: 'BILLING',
        params: { userId: TARGET_USER_ID },
        body: { accessProfileId },
      });

      expectForbidden(next);
      expect(routeMocks.updateTeamMember).not.toHaveBeenCalled();
    });

    it('lets a BILLING caller change a role without touching the profile', async () => {
      const { next } = await invokeTeamRoute('updateTeamMember', {
        role: 'BILLING',
        params: { userId: TARGET_USER_ID },
        body: { role: 'BILLING' },
      });

      expect(next).not.toHaveBeenCalled();
      expect(routeMocks.updateTeamMember).toHaveBeenCalledWith(expect.objectContaining({ data: { role: 'BILLING' } }));
      expect(findAuditLogEntry('TEAM_MEMBER_ACCESS_PROFILE_UPDATED')).toBeUndefined();
    });
  });
});

describe('access profile routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('create passes the parsed request to the service and records the new profile', async () => {
    const team = makeTeam();
    routeMocks.createAccessProfile.mockResolvedValue({ team, accessProfile: makeAccessProfile({ isDefault: true }) });

    const { res, next } = await invokeTeamRoute('createAccessProfile', { body: { ...ACCESS_PROFILE_REQUEST, isDefault: true } });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.createAccessProfile).toHaveBeenCalledWith({
      runningUserId: RUNNING_USER_ID,
      teamId: TEAM_ID,
      request: { name: 'Read only', description: null, isDefault: true, policy: { tools: ['query'], operations: [], surfaces: [] } },
    });
    expect(routeMocks.sendJson).toHaveBeenCalledWith(res, team);
    expect(findAuditLogEntry('TEAM_ACCESS_PROFILE_CREATED')).toEqual(
      expect.objectContaining({
        teamId: TEAM_ID,
        resourceId: ACCESS_PROFILE_ID,
        metadata: { name: 'Read only', isDefault: true, policy: { v: 1, tools: ['query'], operations: [], surfaces: [] } },
      }),
    );
  });

  it('update passes the profile id from the path and records the before and after', async () => {
    const team = makeTeam();
    routeMocks.updateAccessProfile.mockResolvedValue({
      team,
      previousAccessProfile: makeAccessProfile(),
      accessProfile: makeAccessProfile({ name: 'Renamed', version: 2, memberCount: 3 }),
    });

    const { res, next } = await invokeTeamRoute('updateAccessProfile', {
      params: { id: ACCESS_PROFILE_ID },
      body: { ...ACCESS_PROFILE_REQUEST, name: 'Renamed' },
    });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.updateAccessProfile).toHaveBeenCalledWith({
      runningUserId: RUNNING_USER_ID,
      teamId: TEAM_ID,
      id: ACCESS_PROFILE_ID,
      request: expect.objectContaining({ name: 'Renamed' }),
    });
    expect(routeMocks.sendJson).toHaveBeenCalledWith(res, team);
    expect(findAuditLogEntry('TEAM_ACCESS_PROFILE_UPDATED')?.metadata).toEqual(
      expect.objectContaining({ name: 'Renamed', previousName: 'Read only', memberCount: 3 }),
    );
  });

  describe('delete', () => {
    function givenDeleteResult({
      reassignedUserIds = [],
      reassignedInvitationCount = 0,
    }: {
      reassignedUserIds?: string[];
      reassignedInvitationCount?: number;
    }) {
      routeMocks.deleteAccessProfile.mockResolvedValue({
        team: makeTeam(),
        deletedAccessProfile: makeAccessProfile({ id: ACCESS_PROFILE_ID }),
        reassignedUserIds,
        reassignedInvitationCount,
      });
    }

    function getReassignTarget() {
      return routeMocks.deleteAccessProfile.mock.calls[0][0].reassignToAccessProfileId;
    }

    beforeEach(() => {
      givenDeleteResult({});
    });

    it('parses reassignTo=FULL_ACCESS to null', async () => {
      await invokeTeamRoute('deleteAccessProfile', { params: { id: ACCESS_PROFILE_ID }, query: { reassignTo: 'FULL_ACCESS' } });

      expect(routeMocks.deleteAccessProfile).toHaveBeenCalledWith(
        expect.objectContaining({ runningUserId: RUNNING_USER_ID, teamId: TEAM_ID, id: ACCESS_PROFILE_ID }),
      );
      expect(getReassignTarget()).toBeNull();
    });

    it('passes a profile id in reassignTo through unchanged', async () => {
      await invokeTeamRoute('deleteAccessProfile', { params: { id: ACCESS_PROFILE_ID }, query: { reassignTo: OTHER_ACCESS_PROFILE_ID } });

      expect(getReassignTarget()).toBe(OTHER_ACCESS_PROFILE_ID);
    });

    it('leaves the reassignment undefined when reassignTo is omitted', async () => {
      await invokeTeamRoute('deleteAccessProfile', { params: { id: ACCESS_PROFILE_ID } });

      expect(getReassignTarget()).toBeUndefined();
    });

    it('rejects a reassignTo that is neither a profile id nor FULL_ACCESS', async () => {
      const { next } = await invokeTeamRoute('deleteAccessProfile', {
        params: { id: ACCESS_PROFILE_ID },
        query: { reassignTo: 'everyone' },
      });

      expect(next.mock.calls[0][0]).toBeInstanceOf(UserFacingError);
      expect(routeMocks.deleteAccessProfile).not.toHaveBeenCalled();
    });

    it('omits the reassignment destination from the audit entry when nothing was moved', async () => {
      await invokeTeamRoute('deleteAccessProfile', { params: { id: ACCESS_PROFILE_ID }, query: { reassignTo: OTHER_ACCESS_PROFILE_ID } });

      const { metadata } = findAuditLogEntry('TEAM_ACCESS_PROFILE_DELETED');
      expect(metadata).not.toHaveProperty('reassignedToAccessProfileId');
      expect(metadata).not.toHaveProperty('reassignedToAccessProfileName');
      expect(metadata).toEqual(expect.objectContaining({ name: 'Read only', reassignedUserIds: [], reassignedInvitationCount: 0 }));
    });

    it('records the destination profile in the audit entry when members were moved', async () => {
      givenDeleteResult({ reassignedUserIds: [TARGET_USER_ID] });

      await invokeTeamRoute('deleteAccessProfile', { params: { id: ACCESS_PROFILE_ID }, query: { reassignTo: OTHER_ACCESS_PROFILE_ID } });

      expect(findAuditLogEntry('TEAM_ACCESS_PROFILE_DELETED').metadata).toEqual(
        expect.objectContaining({
          reassignedToAccessProfileId: OTHER_ACCESS_PROFILE_ID,
          reassignedToAccessProfileName: 'Data loaders',
          reassignedUserIds: [TARGET_USER_ID],
          reassignedInvitationCount: 0,
        }),
      );
    });

    it('records full access as the destination when only invitations were moved', async () => {
      givenDeleteResult({ reassignedInvitationCount: 2 });

      await invokeTeamRoute('deleteAccessProfile', { params: { id: ACCESS_PROFILE_ID }, query: { reassignTo: 'FULL_ACCESS' } });

      expect(findAuditLogEntry('TEAM_ACCESS_PROFILE_DELETED').metadata).toEqual(
        expect.objectContaining({
          reassignedToAccessProfileId: null,
          reassignedToAccessProfileName: 'Full access',
          reassignedUserIds: [],
          reassignedInvitationCount: 2,
        }),
      );
    });
  });
});

describe('createOrUpdateSamlConfig', () => {
  const SAML_REQUEST = {
    idpEntityId: 'https://idp.example.com/metadata',
    idpSsoUrl: 'https://idp.example.com/sso',
    idpCertificate: 'REQUEST-CERT',
    signRequests: false,
    attributeMapping: {},
  };
  const HTTP_SSO_URL = 'http://idp.example.com/sso';

  beforeEach(() => {
    vi.clearAllMocks();
    routeMocks.hasVerifiedDomain.mockResolvedValue(true);
    routeMocks.createOrUpdateSamlConfiguration.mockImplementation(async (_teamId: string, _userId: string, data: unknown) => ({
      isNew: true,
      previous: null,
      result: { samlConfiguration: { id: 'saml-config-1', ...(data as object) } },
    }));
  });

  function expectRejectedIdpUrl(next: Mock) {
    expect(next).toHaveBeenCalledTimes(1);
    const [error] = next.mock.calls[0];
    expect(error).toBeInstanceOf(UserFacingError);
    expect(error.message).toBe('The IdP SSO URL must be an https URL.');
    expect(routeMocks.createOrUpdateSamlConfiguration).not.toHaveBeenCalled();
    expect(routeMocks.sendJson).not.toHaveBeenCalled();
    expect(routeMocks.createTeamAuditLog).not.toHaveBeenCalled();
  }

  it('rejects an http SSO URL in the request without writing anything', async () => {
    const { next } = await invokeTeamRoute('createOrUpdateSamlConfig', { body: { ...SAML_REQUEST, idpSsoUrl: HTTP_SSO_URL } });

    expectRejectedIdpUrl(next);
    expect(isAllowedIdpUrl).toHaveBeenCalledWith(HTTP_SSO_URL);
  });

  it('rejects an http SSO URL read from metadata even when the request URL is https', async () => {
    vi.mocked(samlService.parseIdpMetadata).mockResolvedValue({
      entityId: 'https://idp.example.com/metadata',
      ssoUrl: HTTP_SSO_URL,
      certificate: 'METADATA-CERT',
    } as never);

    const { next } = await invokeTeamRoute('createOrUpdateSamlConfig', {
      body: { ...SAML_REQUEST, idpMetadataXml: '<EntityDescriptor/>' },
    });

    expectRejectedIdpUrl(next);
    // The metadata URL replaces the one in the request, so it is the one that has to pass
    expect(isAllowedIdpUrl).toHaveBeenCalledWith(HTTP_SSO_URL);
    expect(isAllowedIdpUrl).not.toHaveBeenCalledWith(SAML_REQUEST.idpSsoUrl);
  });

  it('saves an https SSO URL and records the new configuration', async () => {
    const { next } = await invokeTeamRoute('createOrUpdateSamlConfig', { body: SAML_REQUEST });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.createOrUpdateSamlConfiguration).toHaveBeenCalledWith(TEAM_ID, RUNNING_USER_ID, SAML_REQUEST);
    expect(routeMocks.sendJson).toHaveBeenCalledTimes(1);
    expect(findAuditLogEntry('SSO_SAML_CONFIG_CREATED').metadata).toEqual(
      expect.objectContaining({ provider: 'SAML', idpSsoUrl: SAML_REQUEST.idpSsoUrl, certificateAdded: true }),
    );
  });

  it('saves the values from allowed metadata in place of the ones in the request', async () => {
    vi.mocked(samlService.parseIdpMetadata).mockResolvedValue({
      entityId: 'https://idp.example.com/metadata-entity',
      ssoUrl: 'https://idp.example.com/metadata-sso',
      certificate: 'METADATA-CERT',
    } as never);

    const { next } = await invokeTeamRoute('createOrUpdateSamlConfig', {
      body: { ...SAML_REQUEST, idpMetadataXml: '<EntityDescriptor/>' },
    });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.createOrUpdateSamlConfiguration).toHaveBeenCalledWith(
      TEAM_ID,
      RUNNING_USER_ID,
      expect.objectContaining({
        idpEntityId: 'https://idp.example.com/metadata-entity',
        idpSsoUrl: 'https://idp.example.com/metadata-sso',
        idpCertificate: 'METADATA-CERT',
      }),
    );
  });

  it('defers the scheme policy to isAllowedIdpUrl, so http saves when the policy allows it', async () => {
    vi.mocked(isAllowedIdpUrl).mockReturnValueOnce(true);

    const { next } = await invokeTeamRoute('createOrUpdateSamlConfig', { body: { ...SAML_REQUEST, idpSsoUrl: HTTP_SSO_URL } });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.createOrUpdateSamlConfiguration).toHaveBeenCalledWith(
      TEAM_ID,
      RUNNING_USER_ID,
      expect.objectContaining({ idpSsoUrl: HTTP_SSO_URL }),
    );
  });

  it('requires a verified domain before anything else', async () => {
    routeMocks.hasVerifiedDomain.mockResolvedValue(false);

    const { next } = await invokeTeamRoute('createOrUpdateSamlConfig', { body: SAML_REQUEST });

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBeInstanceOf(UserFacingError);
    expect(next.mock.calls[0][0].message).toBe('At least one verified domain is required to configure SSO.');
    expect(isAllowedIdpUrl).not.toHaveBeenCalled();
    expect(routeMocks.createOrUpdateSamlConfiguration).not.toHaveBeenCalled();
  });

  it.each(['parseSamlMetadata', 'createOrUpdateSamlConfig'] as const)(
    'reports why the metadata was rejected as a user facing error (%s)',
    async (route) => {
      const message = 'Failed to parse SAML metadata: Invalid SAML metadata: missing required fields';
      vi.mocked(samlService.parseIdpMetadata).mockRejectedValueOnce(new Error(message));
      const body = route === 'parseSamlMetadata' ? { metadataXml: '<xml />' } : { ...SAML_REQUEST, idpMetadataXml: '<xml />' };

      const { next } = await invokeTeamRoute(route, { body });

      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toBeInstanceOf(UserFacingError);
      expect(next.mock.calls[0][0].message).toBe(message);
    },
  );
});

describe('updateTeamMemberStatusAndRole - deactivation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routeMocks.canRunningUserUpdateTargetUserOrThrow.mockResolvedValue(undefined);
    routeMocks.findMemberRoleAndStatus.mockResolvedValue({ role: 'MEMBER', status: 'ACTIVE' });
  });

  function mockServiceResult({ status, allSessionsRevoked }: { status: 'ACTIVE' | 'INACTIVE'; allSessionsRevoked: boolean }) {
    routeMocks.updateTeamMemberStatusAndRole.mockResolvedValue({
      team: { id: TEAM_ID, members: [{ userId: TARGET_USER_ID, role: 'MEMBER', status }] },
      previousMember: { role: 'MEMBER', status: status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE', email: 'member@example.com' },
      allSessionsRevoked,
    });
  }

  function deactivate() {
    return invokeTeamRoute('updateTeamMemberStatusAndRole', { params: { userId: TARGET_USER_ID }, body: { status: 'INACTIVE' } });
  }

  it('responds with the team when the member was deactivated and every session was revoked', async () => {
    mockServiceResult({ status: 'INACTIVE', allSessionsRevoked: true });

    const { next } = await deactivate();

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.sendJson).toHaveBeenCalledTimes(1);
    expect(routeMocks.canRunningUserUpdateTargetUserOrThrow).toHaveBeenCalledWith({
      teamId: TEAM_ID,
      runningUserRole: 'ADMIN',
      userId: TARGET_USER_ID,
    });
    expect(findAuditLogEntry('TEAM_MEMBER_STATUS_UPDATED').metadata).toEqual(
      expect.objectContaining({ newStatus: 'INACTIVE', allSessionsRevoked: true }),
    );
  });

  it('tells the admin, instead of reporting success, when the sessions could not be revoked', async () => {
    mockServiceResult({ status: 'INACTIVE', allSessionsRevoked: false });

    const { next } = await deactivate();

    expect(routeMocks.sendJson).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    const [error] = next.mock.calls[0];
    expect(error).toBeInstanceOf(UserFacingError);
    expect(error.message).toMatch(/deactivated, but their active sessions could not be signed out/);
    // the change itself is committed, so it is still audited - with the truth about the sessions
    expect(findAuditLogEntry('TEAM_MEMBER_STATUS_UPDATED').metadata).toEqual(
      expect.objectContaining({ newStatus: 'INACTIVE', allSessionsRevoked: false }),
    );
  });

  it('does not treat a reactivation, which revokes nothing, as a failed revocation', async () => {
    routeMocks.findMemberRoleAndStatus.mockResolvedValue({ role: 'MEMBER', status: 'INACTIVE' });
    mockServiceResult({ status: 'ACTIVE', allSessionsRevoked: false });

    const { next } = await invokeTeamRoute('updateTeamMemberStatusAndRole', {
      params: { userId: TARGET_USER_ID },
      body: { status: 'ACTIVE' },
    });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.sendJson).toHaveBeenCalledTimes(1);
  });
});

describe('saveDomainVerification', () => {
  const DOMAIN = 'example-team.com';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function mockSavedClaim(status: 'PENDING' | 'VERIFIED') {
    routeMocks.saveDomainVerification.mockResolvedValue({ id: 'claim-1', teamId: TEAM_ID, domain: DOMAIN, status });
  }

  it('audits a new or re-issued claim as added and PENDING, without the verification code', async () => {
    mockSavedClaim('PENDING');

    const { next } = await invokeTeamRoute('saveDomainVerification', { body: { domain: DOMAIN } });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.saveDomainVerification).toHaveBeenCalledWith(
      TEAM_ID,
      DOMAIN,
      expect.stringMatching(/^jetstream-verification=[0-9a-f]{32}$/),
      RUNNING_USER_ID,
    );
    expect(findAuditLogEntry('DOMAIN_VERIFICATION_ADDED')).toEqual(
      expect.objectContaining({ resourceId: 'claim-1', metadata: { domain: DOMAIN, status: 'PENDING' } }),
    );
  });

  it('returns an already VERIFIED domain without recording that a PENDING claim was added', async () => {
    mockSavedClaim('VERIFIED');

    const { next } = await invokeTeamRoute('saveDomainVerification', { body: { domain: DOMAIN } });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.sendJson).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: 'VERIFIED' }));
    expect(routeMocks.createTeamAuditLog).not.toHaveBeenCalled();
  });
});

describe('createOrUpdateOidcConfig - stored client secret', () => {
  const STORED_ISSUER = 'https://idp.example.com';
  const STORED_CLIENT_ID = 'client-1';
  const OIDC_REQUEST = { name: 'IdP', issuer: STORED_ISSUER, clientId: STORED_CLIENT_ID, scopes: ['openid'], attributeMapping: {} };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(OidcConfigurationRequestSchema.parse).mockImplementation(((value: unknown) => value) as never);
    vi.mocked(encryptSecret).mockImplementation(((secret: string) => `encrypted(${secret})`) as never);
    vi.mocked(oidcService.getDiscoveredConfigForSaving).mockResolvedValue({
      authorizationEndpoint: `${STORED_ISSUER}/authorize`,
      tokenEndpoint: `${STORED_ISSUER}/token`,
      jwksUri: `${STORED_ISSUER}/jwks`,
    } as never);
    assertDomainResolvesToPublicIpMock.mockResolvedValue(undefined);
    routeMocks.hasVerifiedDomain.mockResolvedValue(true);
    routeMocks.getSsoConfiguration.mockResolvedValue({
      oidcConfiguration: { issuer: STORED_ISSUER, clientId: STORED_CLIENT_ID, clientSecret: 'stored-encrypted-secret' },
    });
    routeMocks.createOrUpdateOidcConfiguration.mockResolvedValue({ isNew: false, previous: null, result: { oidcConfiguration: null } });
  });

  function expectSecretRequired(next: Mock) {
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].message).toBe('Client Secret is required when changing the Issuer or Client ID.');
    // refused before any request leaves for the (new) issuer, and before anything is written
    expect(oidcService.getDiscoveredConfigForSaving).not.toHaveBeenCalled();
    expect(routeMocks.createOrUpdateOidcConfiguration).not.toHaveBeenCalled();
  }

  it('keeps the stored secret when the issuer and client id are unchanged', async () => {
    const { next } = await invokeTeamRoute('createOrUpdateOidcConfig', { body: OIDC_REQUEST });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.createOrUpdateOidcConfiguration).toHaveBeenCalledWith(
      TEAM_ID,
      RUNNING_USER_ID,
      expect.objectContaining({ clientSecret: null }),
    );
  });

  it('treats a trailing slash on the issuer as unchanged', async () => {
    const { next } = await invokeTeamRoute('createOrUpdateOidcConfig', { body: { ...OIDC_REQUEST, issuer: `${STORED_ISSUER}/` } });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.createOrUpdateOidcConfiguration).toHaveBeenCalledTimes(1);
  });

  it('refuses to send the stored secret to a different issuer', async () => {
    const { next } = await invokeTeamRoute('createOrUpdateOidcConfig', {
      body: { ...OIDC_REQUEST, issuer: 'https://attacker.example.net' },
    });

    expectSecretRequired(next);
  });

  it('refuses to reuse the stored secret for a different client id', async () => {
    const { next } = await invokeTeamRoute('createOrUpdateOidcConfig', { body: { ...OIDC_REQUEST, clientId: 'client-2' } });

    expectSecretRequired(next);
  });

  it('accepts a changed issuer when the secret is entered again', async () => {
    const { next } = await invokeTeamRoute('createOrUpdateOidcConfig', {
      body: { ...OIDC_REQUEST, issuer: 'https://new-idp.example.com', clientSecret: 'new-secret' },
    });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.createOrUpdateOidcConfiguration).toHaveBeenCalledWith(
      TEAM_ID,
      RUNNING_USER_ID,
      expect.objectContaining({ issuer: 'https://new-idp.example.com', clientSecret: 'encrypted(new-secret)' }),
    );
  });
});

describe('team invitation - current session', () => {
  const token = '3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
  const session = { id: 'current-session', provider: 'saml', emailMfaVerified: true };

  beforeEach(() => {
    vi.clearAllMocks();
    routeMocks.acceptTeamInvitation.mockResolvedValue({ email: 'invitee@example.com', role: 'MEMBER', accessProfileId: null });
    routeMocks.verifyTeamInvitation.mockResolvedValue({ canEnroll: true });
  });

  it('identifies the current session when accepting so it stays signed in', async () => {
    const { next } = await invokeTeamRoute('acceptInvitation', { params: { token }, session });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.acceptTeamInvitation).toHaveBeenCalledWith(
      expect.objectContaining({
        currentSessionId: 'current-session',
        currentSessionProvider: 'saml',
        currentSessionEmailMfaVerified: true,
      }),
    );
  });

  it('checks the invitation against the current session', async () => {
    await invokeTeamRoute('verifyInvitation', { params: { token }, session });

    expect(routeMocks.verifyTeamInvitation).toHaveBeenCalledWith(
      expect.objectContaining({ currentSessionProvider: 'saml', currentSessionEmailMfaVerified: true }),
    );
  });
});

describe('updateSsoSettings - policy session revocation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routeMocks.revokeSessionThatViolateLoginConfiguration.mockResolvedValue(4);
    routeMocks.updateSsoSettings.mockResolvedValue({
      previousSettings: {
        ssoEnabled: false,
        ssoJitProvisioningEnabled: false,
        ssoBypassEnabled: true,
        ssoBypassEnabledRoles: ['ADMIN'],
        ssoRequireMfa: false,
      },
      result: { id: 'login-config-1', ssoEnabled: true },
    });
  });

  it.each([true, false])('revokes violating sessions when ssoEnabled is updated to %s', async (ssoEnabled) => {
    const { next } = await invokeTeamRoute('updateSsoSettings', {
      body: {
        ssoEnabled,
        ssoJitProvisioningEnabled: false,
        ssoBypassEnabled: true,
        ssoBypassEnabledRoles: ['ADMIN'],
      },
    });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.revokeSessionThatViolateLoginConfiguration).toHaveBeenCalledWith({
      teamId: TEAM_ID,
      skipUserIds: [RUNNING_USER_ID],
    });
    expect(findAuditLogEntry('SSO_SETTINGS_UPDATED').metadata).toEqual(expect.objectContaining({ sessionsRevoked: 4 }));
  });
});

describe('SSO provider switched or removed - policy session revocation', () => {
  const OIDC_REQUEST = {
    name: 'IdP',
    issuer: 'https://idp.example.com',
    clientId: 'client-1',
    clientSecret: 'secret',
    attributeMapping: {},
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(OidcConfigurationRequestSchema.parse).mockImplementation(((value: unknown) => value) as never);
    vi.mocked(oidcService.getDiscoveredConfigForSaving).mockResolvedValue({} as never);
    assertDomainResolvesToPublicIpMock.mockResolvedValue(undefined);
    routeMocks.hasVerifiedDomain.mockResolvedValue(true);
    routeMocks.getSsoConfiguration.mockResolvedValue({ oidcConfiguration: null });
    routeMocks.revokeSessionThatViolateLoginConfiguration.mockResolvedValue(2);
  });

  function mockProviderChange(isActiveSsoProviderChanged: boolean) {
    routeMocks.createOrUpdateSamlConfiguration.mockResolvedValue({ isNew: true, previous: null, isActiveSsoProviderChanged, result: {} });
    routeMocks.createOrUpdateOidcConfiguration.mockResolvedValue({ isNew: true, previous: null, isActiveSsoProviderChanged, result: {} });
    routeMocks.deleteSamlConfiguration.mockResolvedValue({ deletedConfig: {}, affectedIdentitiesCount: 0, isActiveSsoProviderChanged });
    routeMocks.deleteOidcConfiguration.mockResolvedValue({ deletedConfig: {}, affectedIdentitiesCount: 0, isActiveSsoProviderChanged });
  }

  const routes = [
    { route: 'createOrUpdateSamlConfig', body: { idpSsoUrl: 'https://idp.example.com/sso' }, action: 'SSO_SAML_CONFIG_CREATED' },
    { route: 'createOrUpdateOidcConfig', body: OIDC_REQUEST, action: 'SSO_OIDC_CONFIG_CREATED' },
    { route: 'deleteSamlConfig', body: {}, action: 'SSO_SAML_CONFIG_DELETED' },
    { route: 'deleteOidcConfig', body: {}, action: 'SSO_OIDC_CONFIG_DELETED' },
  ] as const;

  it.each(routes)('$route revokes violating sessions when the provider in use changed', async ({ route, body, action }) => {
    mockProviderChange(true);

    const { next } = await invokeTeamRoute(route, { body });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.revokeSessionThatViolateLoginConfiguration).toHaveBeenCalledWith({
      teamId: TEAM_ID,
      skipUserIds: [RUNNING_USER_ID],
    });
    expect(findAuditLogEntry(action).metadata).toEqual(expect.objectContaining({ sessionsRevoked: 2 }));
  });

  it.each(routes)('$route revokes nothing when the provider in use stays the same', async ({ route, body }) => {
    mockProviderChange(false);

    const { next } = await invokeTeamRoute(route, { body });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.revokeSessionThatViolateLoginConfiguration).not.toHaveBeenCalled();
  });

  it.each(routes)('$route still reports the saved change when the revocation fails', async ({ route, body }) => {
    mockProviderChange(true);
    routeMocks.revokeSessionThatViolateLoginConfiguration.mockRejectedValue(new Error('connection lost'));

    const { next } = await invokeTeamRoute(route, { body });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.sendJson).toHaveBeenCalledTimes(1);
  });
});

describe('audit log date range', () => {
  const querySchema = routeDefinition.getTeamAuditLogs.validators.query;

  it('includes the whole day when the end date has no time', () => {
    expect(querySchema.parse({ endDate: '2026-12-22' }).endDate).toEqual(new Date('2026-12-22T23:59:59.999Z'));
  });

  it('keeps an end date that has a time as is', () => {
    expect(querySchema.parse({ endDate: '2026-12-22T07:59:59.999Z' }).endDate).toEqual(new Date('2026-12-22T07:59:59.999Z'));
  });
});

describe('audit log CSV export', () => {
  const OLDEST_RECORD_DATE = new Date('2026-12-01T10:00:00.000Z');
  const record = { createdAt: OLDEST_RECORD_DATE, user: null, action: 'TEAM_UPDATED', resource: 'team' };

  async function exportCsv(query: Record<string, string>, truncated = false) {
    routeMocks.getTeamAuditLogsForExport.mockReset();
    routeMocks.getTeamAuditLogsForExport.mockResolvedValue({ records: [record], truncated });
    const req = {
      params: { teamId: TEAM_ID },
      query,
      headers: { accept: 'text/csv' },
      get: () => undefined,
      session: { user: { id: RUNNING_USER_ID, teamMembership: { teamId: TEAM_ID, role: 'ADMIN', status: 'ACTIVE' } } },
    };
    const res = { locals: { requestId: 'req-1' }, setHeader: vi.fn(), send: vi.fn() };
    const next = vi.fn();
    await routeDefinition.getTeamAuditLogs.controllerFn()(req as never, res as never, next);
    expect(next).not.toHaveBeenCalled();
    const exportStart = res.setHeader.mock.calls.find(([name]) => name === HTTP.HEADERS.X_AUDIT_LOG_EXPORT_START)?.[1];
    return { range: routeMocks.getTeamAuditLogsForExport.mock.calls[0][0], exportStart };
  }

  it('exports the most recent year when more than a year is requested, and reports the actual start', async () => {
    const { range, exportStart } = await exportCsv({ startDate: '2024-01-01T00:00:00.000Z', endDate: '2026-12-22T23:59:59.999Z' });

    expect(range.startDate).toEqual(new Date('2025-12-21T23:59:59.999Z'));
    expect(exportStart).toBe('2025-12-21T23:59:59.999Z');
  });

  it('exports a range within a year as requested', async () => {
    const { range, exportStart } = await exportCsv({ startDate: '2025-12-22T00:00:00.000Z', endDate: '2026-12-22T23:59:59.999Z' });

    expect(range.startDate).toEqual(new Date('2025-12-22T00:00:00.000Z'));
    expect(exportStart).toBeUndefined();
  });

  it('defaults to the last 30 days without a start date', async () => {
    const { range, exportStart } = await exportCsv({ endDate: '2026-12-22T00:00:00.000Z' });

    expect(range.startDate).toEqual(new Date('2026-11-22T00:00:00.000Z'));
    expect(exportStart).toBeUndefined();
  });

  it('reports the oldest exported entry when the record limit cut the export short', async () => {
    const { exportStart } = await exportCsv({ startDate: '2026-10-01', endDate: '2026-12-22' }, true);

    expect(exportStart).toBe(OLDEST_RECORD_DATE.toISOString());
  });
});

describe('canvas installation key', () => {
  async function getInstallationKey({ salesforceCanvas, configuredKey }: { salesforceCanvas: boolean; configuredKey: string | null }) {
    routeMocks.sendJson.mockReset();
    routeMocks.createTeamAuditLog.mockReset();
    routeMocks.findEntitlements.mockReset();
    routeMocks.findEntitlements.mockResolvedValue({ salesforceCanvas });
    envMock.SFDX_INSTALLATION_PASSWORD = configuredKey;
    const req = {
      params: { teamId: TEAM_ID },
      query: {},
      headers: {},
      get: () => undefined,
      session: { user: { id: RUNNING_USER_ID, teamMembership: { teamId: TEAM_ID, role: 'ADMIN', status: 'ACTIVE' } } },
    };
    const res = { locals: { requestId: 'req-1' }, setHeader: vi.fn() };
    const next = vi.fn();
    await routeDefinition.getCanvasInstallationKey.controllerFn()(req as never, res as never, next);
    return { next, res };
  }

  afterEach(() => {
    envMock.SFDX_INSTALLATION_PASSWORD = null;
  });

  it('returns the key to an entitled team without caching it, and audits the view without recording the key', async () => {
    const { next, res } = await getInstallationKey({ salesforceCanvas: true, configuredKey: 'test-key' });

    expect(next).not.toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(routeMocks.sendJson).toHaveBeenCalledWith(res, { installationKey: 'test-key' });
    expect(routeMocks.createTeamAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: TEAM_ID, userId: RUNNING_USER_ID, action: 'CANVAS_INSTALLATION_KEY_VIEWED' }),
    );
    expect(JSON.stringify(routeMocks.createTeamAuditLog.mock.calls)).not.toContain('test-key');
  });

  it('refuses a team without the entitlement', async () => {
    const { next } = await getInstallationKey({ salesforceCanvas: false, configuredKey: 'test-key' });

    expect(next).toHaveBeenCalledWith(expect.any(NotAllowedError));
    expect(routeMocks.sendJson).not.toHaveBeenCalled();
    expect(routeMocks.createTeamAuditLog).not.toHaveBeenCalled();
  });

  it('returns null and does not audit when no key is configured', async () => {
    const { next, res } = await getInstallationKey({ salesforceCanvas: true, configuredKey: null });

    expect(next).not.toHaveBeenCalled();
    expect(routeMocks.sendJson).toHaveBeenCalledWith(res, { installationKey: null });
    expect(routeMocks.createTeamAuditLog).not.toHaveBeenCalled();
  });
});
