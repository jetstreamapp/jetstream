import { ENV } from '../config/environment';

const appUrl = new URL(ENV.CLIENT_URL);

/**
 * The app's own origin as a string. `URL.origin` is "null" for Electron's custom app scheme, so it is built from
 * protocol and host instead.
 */
export const APP_ORIGIN = `${appUrl.protocol}//${appUrl.host}`;

/**
 * Full origin check (protocol + host). With an app://jetstream/... CLIENT_URL the host alone is just
 * "jetstream", so a matching-host link on another scheme must not be treated as internal.
 */
export function isAppOrigin(url: URL): boolean {
  return url.protocol === appUrl.protocol && url.host === appUrl.host;
}
