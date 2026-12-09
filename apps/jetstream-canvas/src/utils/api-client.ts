import { ApiConnection, getApiRequestFactoryFn } from '@jetstream/salesforce-api';
import { logger } from '@jetstream/shared/client-logger';
import type { Canvas } from '@jetstream/types';
import { isObjectLike } from 'lodash';

// Statuses that the Response constructor refuses to pair with any body, even an empty string
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Salesforce reports response headers either as a `getAllResponseHeaders()` style string or as an object,
 * depending on the proxy. Without them callers lose headers they depend on, such as the Bulk Query `Sforce-Locator`.
 */
function parseResponseHeaders(rawHeaders: unknown): Headers {
  const headers = new Headers();
  const entries: [string, unknown][] =
    typeof rawHeaders === 'string'
      ? rawHeaders
          .split(/\r?\n/)
          .filter((line) => line.includes(':'))
          .map((line): [string, string] => {
            const separatorIndex = line.indexOf(':');
            return [line.slice(0, separatorIndex).trim(), line.slice(separatorIndex + 1).trim()];
          })
      : isObjectLike(rawHeaders)
        ? Object.entries(rawHeaders as Record<string, unknown>)
        : [];
  for (const [name, value] of entries) {
    try {
      if (name && value != null) {
        headers.append(name, String(value));
      }
    } catch {
      // skip headers with names or values that Headers rejects rather than failing the whole response
    }
  }
  return headers;
}

export function buildCanvasResponse({ payload, status, statusText, responseHeaders }: Canvas.SfdcCanvasClientResponse): Response {
  const body = NULL_BODY_STATUSES.has(status) ? null : isObjectLike(payload) ? JSON.stringify(payload) : payload;
  return new Response(body, { status, statusText, headers: parseResponseHeaders(responseHeaders) });
}

export const fetchFn: Parameters<typeof getApiRequestFactoryFn>[0] = (url, options) => {
  return new Promise<Response>((resolve, reject) => {
    const headers = { ...(options.headers as Record<string, string>) };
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
