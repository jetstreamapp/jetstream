/**
 * Turns whatever an admin pastes (a My Domain name, a host, a Lightning url or a deep link) into the Salesforce
 * host to open, so a package install link lands in the org they mean instead of wherever the browser last logged in.
 *
 * This mirrors `parseSalesforceLoginUrl` in `libs/shared/ui-core/src/orgs/salesforce-login-url.utils.ts`, which the
 * docs site cannot import. Keep the two in step when Salesforce adds a host shape.
 */

const MY_SALESFORCE_SUFFIX = '.my.salesforce.com';
const SANDBOX_SEGMENT = 'sandbox';
const KNOWN_HOST_SUFFIXES = [MY_SALESFORCE_SUFFIX, '.lightning.force.com', '.my.salesforce-setup.com', '.my.site.com'];
const ENVIRONMENT_SEGMENTS = [SANDBOX_SEGMENT, 'develop', 'scratch', 'trailblaze', 'demo', 'patch', 'free'];
const DOMAIN_LABEL_REGEX = /^[a-z0-9-]+$/;
const SHORTHAND_ERROR = 'Enter a Salesforce domain, such as acme or acme--uat.sandbox';

export interface SalesforceDomain {
  /** Host of the org that was entered, e.g. `acme--uat.sandbox.my.salesforce.com` */
  host: string;
  isSandbox: boolean;
  /** Host of the production org a sandbox belongs to, e.g. `acme.my.salesforce.com`. Only set for a sandbox. */
  productionHost: string | null;
}

export type ParsedSalesforceDomain = ({ success: true } & SalesforceDomain) | { success: false; error: string };

/** Strips protocol, path, query, fragment, port and credentials, leaving a bare lowercase hostname */
function extractHostname(input: string): string {
  let value = input.trim().toLowerCase();
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  value = value.split(/[/?#]/)[0];
  value = value.split('@').pop() || '';
  return value.split(':')[0];
}

export function parseSalesforceDomain(input: string): ParsedSalesforceDomain {
  const hostname = extractHostname(input || '');
  if (!hostname) {
    return { success: false, error: 'Enter your Salesforce domain' };
  }

  const matchedSuffix = KNOWN_HOST_SUFFIXES.find((suffix) => hostname.endsWith(suffix));
  const domain = matchedSuffix ? hostname.slice(0, -matchedSuffix.length) : hostname;
  if (!domain) {
    return { success: false, error: SHORTHAND_ERROR };
  }

  const segments = domain.split('.');
  if (!segments.every((segment) => DOMAIN_LABEL_REGEX.test(segment))) {
    return { success: false, error: 'Domains can only contain letters, numbers, and hyphens' };
  }
  // Without a Salesforce suffix only shorthand is understood: a name, optionally followed by an environment
  const isShorthand = segments.length === 1 || (segments.length === 2 && ENVIRONMENT_SEGMENTS.includes(segments[1]));
  if (!matchedSuffix && !isShorthand) {
    return { success: false, error: SHORTHAND_ERROR };
  }

  // A `--` separates the domain from the sandbox name, so it implies a sandbox unless another environment is named
  const myDomain = !matchedSuffix && segments.length === 1 && domain.includes('--') ? `${domain}.${SANDBOX_SEGMENT}` : domain;
  const namesOtherEnvironment = segments.length > 1 && segments[1] !== SANDBOX_SEGMENT && ENVIRONMENT_SEGMENTS.includes(segments[1]);
  const isSandbox = myDomain.endsWith(`.${SANDBOX_SEGMENT}`) || (segments[0].includes('--') && !namesOtherEnvironment);
  const productionName = segments[0].split('--')[0];

  return {
    success: true,
    host: `${myDomain}${MY_SALESFORCE_SUFFIX}`,
    isSandbox,
    productionHost: isSandbox && productionName ? `${productionName}${MY_SALESFORCE_SUFFIX}` : null,
  };
}

export function getPackageInstallUrl(host: string, packageVersionId: string): string {
  return `https://${host}/packaging/installPackage.apexp?p0=${packageVersionId}`;
}
