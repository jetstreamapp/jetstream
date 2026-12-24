import { describe, expect, it, vi } from 'vitest';
import { getPackageInstallTarget } from '../salesforce-oauth-client.utils';

vi.mock('@jetstream/shared/data', () => ({ getLocalStore: vi.fn() }));

const DOCS_URL = 'https://docs.getjetstream.app/external-client-apps';

describe('getPackageInstallTarget', () => {
  it('passes the org domain to the docs, so the install links are built for that org', () => {
    expect(getPackageInstallTarget('https://acme.my.salesforce.com')).toEqual({
      isSandbox: false,
      installDocsUrl: `${DOCS_URL}?domain=acme.my.salesforce.com#install-the-package`,
      askAdminDocsUrl: `${DOCS_URL}?domain=acme.my.salesforce.com#ask-your-administrator-to-install-it`,
    });
  });

  it('recognizes a sandbox from its domain', () => {
    const { isSandbox, installDocsUrl } = getPackageInstallTarget('https://acme--uat.sandbox.my.salesforce.com');
    expect(isSandbox).toBe(true);
    expect(installDocsUrl).toBe(`${DOCS_URL}?domain=acme--uat.sandbox.my.salesforce.com#install-the-package`);
  });

  it.each([
    ['https://login.salesforce.com', false],
    ['https://test.salesforce.com', true],
    [null, false],
  ])('links to the docs without a domain for %s, which names no org', (loginUrl, isSandbox) => {
    expect(getPackageInstallTarget(loginUrl)).toEqual({
      isSandbox,
      installDocsUrl: `${DOCS_URL}#install-the-package`,
      askAdminDocsUrl: `${DOCS_URL}#ask-your-administrator-to-install-it`,
    });
  });

  it('trusts what is known about the org over what its url suggests', () => {
    expect(getPackageInstallTarget('https://acme.my.salesforce.com', true).isSandbox).toBe(true);
  });
});
