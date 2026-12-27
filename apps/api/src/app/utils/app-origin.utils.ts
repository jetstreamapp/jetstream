import { ENV, logger } from '@jetstream/api-config';

const LOCALHOST_ORIGIN_PATTERN = /^https?:\/\/localhost(:\d+)?$/;

function getAppOrigins(): Set<string> {
  const origins = new Set<string>();
  const originSources = { JETSTREAM_CLIENT_URL: ENV.JETSTREAM_CLIENT_URL, JETSTREAM_SERVER_URL: ENV.JETSTREAM_SERVER_URL };
  for (const [envVarName, url] of Object.entries(originSources)) {
    try {
      origins.add(new URL(url).origin);
    } catch {
      // A malformed URL shrinks the allowlist and browser requests start failing, so make the cause findable.
      logger.warn({ envVarName, url }, '[ORIGIN] Ignoring malformed URL when building the allowed origin list');
    }
  }
  return origins;
}

const APP_ORIGINS = getAppOrigins();

/**
 * Whether an `Origin` header names one of Jetstream's own pages. Used by cookie-authenticated endpoints outside `/api`,
 * which do not pass through `validateDoubleCSRF`.
 */
export function isAppOrigin(origin: string): boolean {
  if (APP_ORIGINS.has(origin)) {
    return true;
  }
  // The dev servers use arbitrary localhost ports in development.
  return ENV.ENVIRONMENT === 'development' && LOCALHOST_ORIGIN_PATTERN.test(origin);
}
