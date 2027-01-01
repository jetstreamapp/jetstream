import { beforeEach, describe, expect, it, vi } from 'vitest';

const loggerMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

// In-memory stand-in for the Postgres-backed consumed-assertion cache. consumeOnceAsync returns
// true on the first time a key is seen and false thereafter, mirroring the atomic INSERT semantics.
const consumedKeys = vi.hoisted(() => new Set<string>());
const validatePostResponseAsyncMock = vi.hoisted(() => vi.fn());
const getAuthorizeUrlAsyncMock = vi.hoisted(() => vi.fn());
const samlConstructorMock = vi.hoisted(() => vi.fn());

vi.mock('@jetstream/api-config', () => ({
  ENV: {},
  logger: loggerMock,
  DbCacheProvider: class {
    constructor(
      public namespace: string,
      public ttlMs: number,
    ) {}
    async consumeOnceAsync(key: string): Promise<boolean> {
      if (consumedKeys.has(key)) {
        return false;
      }
      consumedKeys.add(key);
      return true;
    }
  },
}));

vi.mock('@node-saml/node-saml', () => ({
  SAML: class {
    constructor(options: unknown) {
      samlConstructorMock(options);
    }
    validatePostResponseAsync = validatePostResponseAsyncMock;
    getAuthorizeUrlAsync = getAuthorizeUrlAsyncMock;
  },
  ValidateInResponseTo: { never: 'never', ifPresent: 'ifPresent', always: 'always' },
}));

// Imported after mocks so the service binds to the mocked api-config / node-saml.
const { samlService } = await import('../saml.service');

const sampleMetadata = `
<EntityDescriptor entityID="https://idp.example.com/metadata" xmlns="urn:oasis:names:tc:SAML:2.0:metadata">
  <IDPSSODescriptor>
    <KeyDescriptor use="signing">
      <KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#">
        <X509Data>
          <X509Certificate>
            MIICsjCCAZqgAwIBAgIBADANBgkqhkiG9w0BAQsFADASMRAwDgYDVQQDEwdFeGFtcGxlMB4XDTIxMDkwMTAwMDAwMFoXDTMxMDgzMTAwMDAwMFowEjEQMA4GA1UEAxMHRXhhbXBsZTCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAO71r0hu+6NLtH4fEcxuXfL7U6zG7TzJ7CVv+Lm7LhV9fYkVbo0VqvEXAMPLE3N4lNIatN3L2P76PP7adnPBAOC9nQ2YDMUqZXcTzR3G3xwWC31dPtq6wMjnYQ5/OoT1nczX7a8cdlD3zIBdkLq1ZGCG2MEBNHct7l1P7Ixw7zY2jEfa7lUxsqk+esq0xk+UWuuV0wxNAqYz/2VbsePQgmN6CSFYf3Y2o/E/5/Z9Q5fPj8f5Ow+gxs3s3xqvL/kkE0zc1bVuhzOPQ6wmk0ZmJY9X2PXKRqvwPJg6HfeJB/NNzvOxEC1ui0L1Hev1d6+u/xK0djUCAwEAATANBgkqhkiG9w0BAQsFAAOCAQEAfZ5pQet7PyYbd40X14t4Vbpi8Sf2m49S2mWuXw5QPgXLaeXVsYvZNYC6+DXL3pc9XjQUMIPyTV6CkS3FV1I2zgpKx7h0FqbajN48G2GJOeyRD82YuA3Fta1k4mt1k6Z0uZZO9yvR45aG6mVZQ7u4Lno7EEp5R/LepAWgGg7iXlZ3We5prlONJSljY81m7EXAMPLE0s/6O8y6zBzZbJt8j+eQy3Fh7f7Jp+8ViLVEe5f49XFuTUQZY6Nh6iDtaQ==
          </X509Certificate>
        </X509Data>
      </KeyInfo>
    </KeyDescriptor>
    <SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example.com/sso" />
  </IDPSSODescriptor>
</EntityDescriptor>
`;

const IDP_ENTITY_ID = 'https://idp.example.com/metadata';

const samlConfig = {
  entityId: 'https://sp.example.com',
  acsUrl: 'https://sp.example.com/acs',
  idpEntityId: IDP_ENTITY_ID,
  idpSsoUrl: 'https://idp.example.com/sso',
  idpCertificate: 'CERT',
  nameIdFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
  wantAssertionsSigned: true,
  signRequests: false,
  spPrivateKey: null,
  spCertificate: null,
} as any;

/** A verified profile as node-saml returns it; `issuer: null` builds an assertion that carries no <Issuer> */
const buildProfile = (assertionId: string, overrides: { issueInstant?: string; nameID?: string; issuer?: string | null } = {}) => ({
  ...(overrides.issuer === null ? {} : { issuer: overrides.issuer ?? IDP_ENTITY_ID }),
  nameID: overrides.nameID ?? 'user@example.com',
  nameIDFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
  getAssertion: () => ({
    Assertion: {
      $: { ID: assertionId, IssueInstant: overrides.issueInstant ?? '2026-05-31T00:00:00Z' },
    },
  }),
});

describe('samlService', () => {
  beforeEach(() => {
    consumedKeys.clear();
    validatePostResponseAsyncMock.mockReset();
  });

  it('parses IdP metadata and extracts SSO details', async () => {
    const parsed = await samlService.parseIdpMetadata(sampleMetadata);

    expect(parsed.entityId).toBe('https://idp.example.com/metadata');
    expect(parsed.ssoUrl).toBe('https://idp.example.com/sso');
    expect(parsed.certificate?.length).toBeGreaterThan(10);
  });

  describe('metadata with an SSO URL per binding', () => {
    const POST_SERVICE =
      '<SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://idp.example.com/POST/SSO"/>';

    it('uses the HTTP-Redirect URL when the HTTP-POST service is listed first', async () => {
      const metadata = sampleMetadata.replace('<SingleSignOnService', `${POST_SERVICE}<SingleSignOnService`);
      expect(metadata).toContain(POST_SERVICE);

      expect((await samlService.parseIdpMetadata(metadata)).ssoUrl).toBe('https://idp.example.com/sso');
    });

    it('still accepts metadata that only lists an HTTP-POST service', async () => {
      const metadata = sampleMetadata.replace(/<SingleSignOnService[^>]*>/, POST_SERVICE);

      expect((await samlService.parseIdpMetadata(metadata)).ssoUrl).toBe('https://idp.example.com/POST/SSO');
    });
  });

  it('rejects metadata containing DOCTYPE declarations', async () => {
    const xxePayload = `<?xml version="1.0"?>
<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
<EntityDescriptor entityID="https://evil.com">&xxe;</EntityDescriptor>`;
    await expect(samlService.parseIdpMetadata(xxePayload)).rejects.toThrow(/DOCTYPE and ENTITY declarations are not allowed/);
  });

  it('rejects metadata whose SSO location is not an http(s) URL', async () => {
    const scriptLocationMetadata = sampleMetadata.replace('Location="https://idp.example.com/sso"', 'Location="javascript:alert(1)//"');
    await expect(samlService.parseIdpMetadata(scriptLocationMetadata)).rejects.toThrow(/not an http\(s\) URL/);
  });

  it('rejects metadata larger than the size limit before parsing it', async () => {
    const oversizedMetadata = sampleMetadata + ' '.repeat(1_000_001);
    await expect(samlService.parseIdpMetadata(oversizedMetadata)).rejects.toThrow(/too large/);
  });

  it('refuses to build a sign-in URL from a stored SSO URL that is not an http(s) URL', async () => {
    await expect(samlService.getAuthorizationUrl({ ...samlConfig, idpSsoUrl: 'javascript:alert(1)//' }, 'team-1')).rejects.toThrow(
      /not a valid web address/,
    );
    expect(samlConstructorMock).not.toHaveBeenCalledWith(expect.objectContaining({ entryPoint: 'javascript:alert(1)//' }));
  });

  describe('the request a sign-in URL carries', () => {
    beforeEach(() => {
      getAuthorizeUrlAsyncMock.mockResolvedValue('https://idp.example.com/sso?SAMLRequest=encoded');
    });

    it('returns the ID node-saml is told to give the AuthnRequest, so the caller can tie it to the browser', async () => {
      const { url, requestId } = await samlService.getAuthorizationUrl(samlConfig, 'team-1', '/app/query');

      expect(url).toBe('https://idp.example.com/sso?SAMLRequest=encoded');
      expect(requestId).toMatch(/^_[0-9a-f]{40}$/);
      expect(samlConstructorMock.mock.calls.at(-1)?.[0].generateUniqueId()).toBe(requestId);
      expect(getAuthorizeUrlAsyncMock).toHaveBeenCalledWith('/app/query', undefined, {});
    });

    it('uses a new ID for every request', async () => {
      const first = await samlService.getAuthorizationUrl(samlConfig, 'team-1');
      const second = await samlService.getAuthorizationUrl(samlConfig, 'team-1');

      expect(first.requestId).not.toBe(second.requestId);
    });
  });

  describe('the request a response answers', () => {
    it('is the request ID the identity provider signed', () => {
      expect(samlService.getAnsweredRequestId({ ...buildProfile('assertion-1'), inResponseTo: '_request-1' } as any)).toBe('_request-1');
    });

    it.each([undefined, '', 42])('is nothing for a response nobody asked for (inResponseTo: %s)', (inResponseTo) => {
      expect(samlService.getAnsweredRequestId({ ...buildProfile('assertion-1'), inResponseTo } as any)).toBeUndefined();
    });

    it('is nothing when the ID could have come from an attribute the identity provider named inResponseTo', () => {
      // node-saml copies attributes onto the profile, so this is what a response that names no request looks like
      const profile = { ...buildProfile('assertion-1'), inResponseTo: '_request-1', attributes: { inResponseTo: '_request-1' } };

      expect(samlService.getAnsweredRequestId(profile as any)).toBeUndefined();
    });
  });

  it('rejects metadata containing ENTITY declarations', async () => {
    const entityPayload = `<?xml version="1.0"?>
<foo><!ENTITY xxe "test"></foo>`;
    await expect(samlService.parseIdpMetadata(entityPayload)).rejects.toThrow(/DOCTYPE and ENTITY declarations are not allowed/);
  });

  it('throws when email is missing in assertion', () => {
    expect(() =>
      samlService.extractUserInfo({ attributes: { uid: 'user-1' }, nameID: undefined } as any, { email: 'mail', userName: 'uid' }),
    ).toThrow(/Email not found/i);
  });

  it('accepts a valid SAML assertion issued by the configured IdP on first use', async () => {
    validatePostResponseAsyncMock.mockResolvedValue({
      profile: buildProfile('assertion-abc', { issuer: IDP_ENTITY_ID }),
      loggedOut: false,
    });

    const profile = await samlService.validateSamlResponse('<SAMLResponse/>', samlConfig, 'team-1');

    expect(profile.nameID).toBe('user@example.com');
  });

  it('passes the configured IdP entity ID to node-saml as idpIssuer', async () => {
    validatePostResponseAsyncMock.mockResolvedValue({ profile: buildProfile('assertion-idp-issuer'), loggedOut: false });

    await samlService.validateSamlResponse('<SAMLResponse/>', samlConfig, 'team-1');

    expect(samlConstructorMock).toHaveBeenCalledWith(expect.objectContaining({ idpIssuer: IDP_ENTITY_ID }));
  });

  it('rejects an assertion issued by a different IdP, even though its signature verified', async () => {
    validatePostResponseAsyncMock.mockResolvedValue({
      profile: buildProfile('assertion-other-tenant', { issuer: 'https://idp.example.com/other-tenant' }),
      loggedOut: false,
    });

    await expect(samlService.validateSamlResponse('<SAMLResponse/>', samlConfig, 'team-1')).rejects.toThrow(
      /not issued by the configured identity provider/i,
    );
    // Rejected before the replay gate, so nothing was recorded as consumed
    expect(consumedKeys.size).toBe(0);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: 'team-1', expectedIssuer: IDP_ENTITY_ID, actualIssuer: 'https://idp.example.com/other-tenant' }),
      expect.any(String),
    );
  });

  it('rejects an assertion that carries no issuer', async () => {
    validatePostResponseAsyncMock.mockResolvedValue({ profile: buildProfile('assertion-no-issuer', { issuer: null }), loggedOut: false });

    await expect(samlService.validateSamlResponse('<SAMLResponse/>', samlConfig, 'team-1')).rejects.toThrow(
      /not issued by the configured identity provider/i,
    );
    expect(consumedKeys.size).toBe(0);
  });

  it('rejects replaying the same assertion a second time', async () => {
    validatePostResponseAsyncMock.mockResolvedValue({ profile: buildProfile('assertion-replay'), loggedOut: false });

    await expect(samlService.validateSamlResponse('<SAMLResponse/>', samlConfig, 'team-1')).resolves.toBeDefined();
    await expect(samlService.validateSamlResponse('<SAMLResponse/>', samlConfig, 'team-1')).rejects.toThrow(
      /already been consumed|replay/i,
    );
  });

  it('fails closed when no assertion identifier can be derived', async () => {
    validatePostResponseAsyncMock.mockResolvedValue({
      profile: { issuer: IDP_ENTITY_ID, nameID: 'user@example.com', getAssertion: () => ({ Assertion: { $: {} } }) },
      loggedOut: false,
    });

    await expect(samlService.validateSamlResponse('<SAMLResponse/>', samlConfig, 'team-1')).rejects.toThrow(
      /Unable to derive a SAML assertion identifier/i,
    );
  });
});
