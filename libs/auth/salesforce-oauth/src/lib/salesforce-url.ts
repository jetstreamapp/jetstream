/**
 * `URL` accepts characters such as `"`, `'`, `$` and backticks in a hostname, so a suffix check on the parsed
 * hostname is not enough to make the value safe to place in markup. Every label must be plain DNS characters.
 */
const SALESFORCE_HOSTNAME_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+salesforce\.com$/;

/**
 * Returns the `https://<host>` origin of a Salesforce URL and throws for anything that is not one.
 * Path, query and fragment are dropped, so the result only ever names a Salesforce host. Credentials and an
 * explicit port are refused rather than dropped, since nothing legitimate sends them.
 */
export function getSalesforceOrigin(value: string): string {
  const { protocol, hostname, port, username, password } = new URL(value);
  if (protocol !== 'https:' || port || username || password || !SALESFORCE_HOSTNAME_PATTERN.test(hostname)) {
    throw new Error('Invalid Salesforce URL');
  }
  return `https://${hostname}`;
}
