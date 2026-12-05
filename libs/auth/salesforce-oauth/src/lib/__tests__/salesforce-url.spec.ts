import { getSalesforceOrigin } from '../salesforce-url';

describe('getSalesforceOrigin', () => {
  it.each([
    ['https://login.salesforce.com', 'https://login.salesforce.com'],
    ['https://acme--uat.sandbox.my.salesforce.com/', 'https://acme--uat.sandbox.my.salesforce.com'],
    ['https://acme.my.salesforce.com:443/some/path?query=1#hash', 'https://acme.my.salesforce.com'],
  ])('reduces %s to its origin', (value, expected) => {
    expect(getSalesforceOrigin(value)).toBe(expected);
  });

  it.each([
    'http://login.salesforce.com',
    'https://salesforce.com.evil.example',
    'https://evilsalesforce.com',
    'https://login.salesforce.com:8443',
    'https://evil.example@acme.my.salesforce.com',
    'https://user:pass@acme.my.salesforce.com',
    'https://a"onerror=alert(1),`.salesforce.com',
    "https://$'.salesforce.com",
    'javascript:alert(1)//.salesforce.com',
    'not a url',
  ])('rejects %s', (value) => {
    expect(() => getSalesforceOrigin(value)).toThrow();
  });
});
