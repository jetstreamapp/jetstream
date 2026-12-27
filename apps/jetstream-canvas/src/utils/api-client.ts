import { ApiConnection, getApiRequestFactoryFn } from '@jetstream/salesforce-api';
import { logger } from '@jetstream/shared/client-logger';
import { HTTP } from '@jetstream/shared/constants';
import type { Canvas } from '@jetstream/types';
import { isObjectLike } from 'lodash';

// Statuses that the Response constructor refuses to pair with any body, even an empty string
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/** The proxy's reply to `Sfdc.canvas.client.ajax`, which the SDK's own type does not describe in full. */
type CanvasAjaxResponse = Canvas.SfdcCanvasClientResponse & { responseHeaders?: unknown };

function appendHeaderIfValid(headers: Headers, name: string, value: unknown) {
  try {
    if (name && value != null) {
      headers.append(name, String(value));
    }
  } catch {
    // skip headers with names or values that Headers rejects rather than failing the whole response
  }
}

/**
 * Salesforce reports response headers either as a `getAllResponseHeaders()` style string or as an object,
 * depending on the proxy. Without them callers lose headers they depend on, such as the Bulk Query `Sforce-Locator`.
 */
function parseResponseHeaders(rawHeaders: CanvasAjaxResponse['responseHeaders']): Headers {
  const headers = new Headers();
  if (typeof rawHeaders === 'string') {
    for (const line of rawHeaders.split(/\r?\n/)) {
      const separatorIndex = line.indexOf(':');
      if (separatorIndex > 0) {
        appendHeaderIfValid(headers, line.slice(0, separatorIndex).trim(), line.slice(separatorIndex + 1).trim());
      }
    }
  } else if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    for (const [name, value] of Object.entries(rawHeaders)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        appendHeaderIfValid(headers, name, item);
      }
    }
  }
  return headers;
}

export function buildCanvasResponse({ payload, status, statusText, responseHeaders }: CanvasAjaxResponse): Response {
  const body = NULL_BODY_STATUSES.has(status) ? null : isObjectLike(payload) ? JSON.stringify(payload) : payload;
  return new Response(body, { status, statusText, headers: parseResponseHeaders(responseHeaders) });
}

const BINARY_BODY_NOT_SUPPORTED_MESSAGE =
  'File uploads are not supported when Jetstream is running inside Salesforce. Use the Jetstream web app, desktop app, or browser extension instead.';

/**
 * The shared adapter sends the access token in both `Authorization` and `X-SFDC-Session`. Only the first is sent from
 * Canvas: the SDK's XHR follows redirects itself, and browsers drop `Authorization` when a redirect changes origin but
 * keep custom headers.
 *
 * No API needs the second header with an OAuth token, which is what Canvas always has. Bulk API 1.0 is the only one that
 * reads it, and it accepts `Authorization` as well. SOAP calls take the session from the envelope.
 */
function omitSessionHeader(headers: Record<string, string>): Record<string, string> {
  const sessionHeaderName = HTTP.HEADERS.X_SFDC_Session.toLowerCase();
  return Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== sessionHeaderName));
}

export const fetchFn: Parameters<typeof getApiRequestFactoryFn>[0] = (url, options) => {
  return new Promise<Response>((resolve, reject) => {
    // The SDK relays requests to Salesforce's frame as messages, and only text bodies are known to arrive intact.
    // A stream can't be sent at all, so fail with a clear reason instead of sending an empty or corrupt upload
    if (options.body && typeof options.body !== 'string') {
      reject(new Error(BINARY_BODY_NOT_SUPPORTED_MESSAGE));
      return;
    }
    const headers = omitSessionHeader(options.headers as Record<string, string>);
    // The Canvas SDK runs the XHR from Salesforce's proxy frame, so a fetch cache mode can't be passed through.
    // Send the headers browsers add for `no-store` instead, which also make the HTTP cache skip its stored copy.
    if (options.cache === 'no-store') {
      headers['Cache-Control'] = 'no-cache';
      headers['Pragma'] = 'no-cache';
    }
    const contentType = Object.entries(headers).find(([key]) => key.toLowerCase() === 'content-type')?.[1] || 'application/json';
    window.Sfdc.canvas.client.ajax(url, {
      client: sr.client,
      method: options.method,
      async: true,
      contentType,
      headers,
      data: options.body,
      // targetOrigin
      success: (response) => {
        try {
          resolve(buildCanvasResponse(response));
        } catch (ex) {
          // This callback runs outside the executor, so a throw here would never reject the promise
          reject(ex);
        }
      },
      failure: (responseText, xhr) => {
        reject(new Error(`Canvas AJAX failed: ${xhr.status} ${responseText}`));
      },
    });
  });
};

export function initApiClient(): ApiConnection {
  return new ApiConnection({
    apiRequestAdapter: getApiRequestFactoryFn(fetchFn),
    userId: 'unknown',
    organizationId: 'unknown',
    accessToken: window.sr.client.oauthToken,
    apiVersion: window.sr.context.environment.version.api,
    instanceUrl: window.sr.client.instanceUrl,
    // refreshToken: window.sr.client.refreshToken, // TODO: do we need/want to use this?
    logger,
    enableLogging: false,
  });
}
