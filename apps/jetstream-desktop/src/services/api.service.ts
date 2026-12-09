import { NotificationMessageV1Response, NotificationMessageV1ResponseSchema } from '@jetstream/desktop/types';
import { HTTP } from '@jetstream/shared/constants';
import { Maybe, UserProfileUiSchema } from '@jetstream/types';
import { app, net } from 'electron';
import logger from 'electron-log';
import { z } from 'zod';
import { ENV } from '../config/environment';
import { getDesktopRequestHeaders } from '../utils/request-headers.utils';

const AuthResponseSuccessSchema = z.object({
  success: z.literal(true),
  userProfile: UserProfileUiSchema,
  encryptionKey: z.string().length(64),
  accessToken: z.string().optional(),
});
const AuthResponseErrorSchema = z.object({ success: z.literal(false), error: z.string() });
const SuccessOrErrorSchema = z.union([AuthResponseSuccessSchema, AuthResponseErrorSchema]);
const LogoutResponseSchema = z.union([z.object({ success: z.literal(true) }), AuthResponseErrorSchema]);

export type AuthResponseSuccess = z.infer<typeof AuthResponseSuccessSchema>;
export type AuthResponseError = z.infer<typeof AuthResponseErrorSchema>;

export async function verifyAuthToken({ accessToken, deviceId }: { deviceId: string; accessToken: string }) {
  const { headers: desktopHeaders, requestId } = getDesktopRequestHeaders({ deviceId, accessToken });
  const headers = {
    Accept: 'application/json',
    ...desktopHeaders,
    [HTTP.HEADERS.X_SUPPORTS_TOKEN_ROTATION]: '1',
  };

  let response: Response;
  try {
    response = await net.fetch(`${ENV.SERVER_URL}/desktop-app/auth/verify`, {
      method: 'POST',
      headers,
    });
  } catch (ex) {
    logger.error('verifyAuthToken network error', { requestId }, ex);
    return { success: false, networkError: true, error: 'Could not reach the server. Please check your connection and try again.' };
  }

  return parseAuthResponse(response, SuccessOrErrorSchema, 'verifyAuthToken', requestId);
}

/**
 * What an auth endpoint's body looks like, for logging, without any of its values. Never log the payload
 * itself: a successful verify response carries the rotated session token and the org-file encryption key,
 * and the log file is far less protected than the files those secure. Which keys arrived (plus where
 * validation failed) is enough to diagnose skew between the server and an older desktop build.
 */
function describePayloadShape(payload: unknown): string[] | string {
  return payload && typeof payload === 'object' ? Object.keys(payload) : typeof payload;
}

/**
 * True when the server itself answered 401, which rejects the session whatever the body looks like. The body of a
 * rejection is not something the server controls once a proxy or error page is involved (empty, HTML, truncated
 * JSON), so it can only ever enrich the message - never decide whether the session survives.
 *
 * A 401 that arrives from a different origin than the configured server is not a verdict on this session: an
 * auth wall (SSO gateway, captive portal) redirected the request, so it stays a transport-level failure.
 */
function isSessionRejection(response: Response): boolean {
  if (response.status !== 401) {
    return false;
  }
  const answeredBy = URL.parse(response.url);
  return !answeredBy || answeredBy.origin === new URL(ENV.SERVER_URL).origin;
}

const SESSION_REJECTED_MESSAGE = 'Your session is no longer valid. Please sign in again.';

/**
 * Shared JSON-response handler for desktop auth endpoints.
 * Differentiates between transport-level failures (non-401 error statuses, non-JSON, malformed JSON,
 * schema mismatch) and deliberate `{success:false}` responses from the server so callers
 * — and our logs — see the real failure cause instead of a generic "Unauthorized".
 * This also surfaces cases where an upstream proxy (Cloudflare Access, etc.) returns
 * HTML for an API request.
 */
async function parseAuthResponse<T extends z.ZodTypeAny>(
  response: Response,
  schema: T,
  label: string,
  requestId: string,
): Promise<z.infer<T> | { success: false; error: string; networkError?: true }> {
  const status = response.status;
  const contentType = response.headers.get('content-type') ?? '';
  const isJson = contentType.includes('application/json');

  if (!isJson) {
    const bodyPreview = await response
      .text()
      .then((text) => text.slice(0, 500))
      .catch(() => '<unreadable body>');
    logger.error(`${label}: non-JSON response`, { requestId, status, contentType, url: response.url, bodyPreview });
    if (isSessionRejection(response)) {
      return { success: false, error: SESSION_REJECTED_MESSAGE };
    }
    // Treat as transport-level failure so callers (e.g. handleCheckAuthEvent) can keep the
    // cached session instead of forcing a logout when an upstream proxy / auth wall returns HTML.
    return {
      success: false,
      networkError: true,
      error: `Unexpected non-JSON response from server (status ${status}). An upstream proxy or auth wall may be blocking the request.`,
    };
  }

  let payload: unknown;
  try {
    payload = (await response.json())?.data;
  } catch (ex) {
    logger.error(`${label}: JSON parse error`, { requestId, status, url: response.url, ex });
    if (isSessionRejection(response)) {
      return { success: false, error: SESSION_REJECTED_MESSAGE };
    }
    // Server claimed JSON but body didn't parse — same situation as above, don't kick the user out.
    return { success: false, networkError: true, error: `Could not parse server response (status ${status}).` };
  }

  if (!response.ok) {
    logger.warn(`${label}: non-2xx response`, {
      requestId,
      status,
      url: response.url,
      payloadKeys: describePayloadShape(payload),
    });
    // Only a 401 means the server rejected the session. Any other failure (a 5xx during an outage, a 429 from the
    // rate limiter) is temporary, so callers keep the cached session instead of signing the user out.
    if (status !== 401) {
      const serverError = (payload as Maybe<{ error?: unknown }>)?.error;
      return {
        success: false,
        networkError: true,
        error: typeof serverError === 'string' ? serverError : `The server could not complete the request (status ${status}).`,
      };
    }
  }

  const results = schema.safeParse(payload);
  if (!results.success) {
    logger.warn(`${label}: schema mismatch`, {
      requestId,
      status,
      url: response.url,
      payloadKeys: describePayloadShape(payload),
      zodIssues: results.error.issues.map(({ path, code, message }) => ({ path: path.join('.'), code, message })),
    });
    return {
      success: false,
      error:
        typeof (payload as { error?: unknown })?.error === 'string'
          ? ((payload as { error: string }).error as string)
          : `Unexpected response shape from server (status ${status}).`,
    };
  }

  return results.data;
}

export async function logout({ accessToken, deviceId }: { deviceId: string; accessToken: string }) {
  const { headers: desktopHeaders, requestId } = getDesktopRequestHeaders({ deviceId, accessToken });
  const headers = { Accept: 'application/json', ...desktopHeaders };

  let response: Response;
  try {
    response = await net.fetch(`${ENV.SERVER_URL}/desktop-app/auth/logout`, {
      method: 'DELETE',
      headers,
    });
  } catch (ex) {
    logger.error('logout network error', { requestId }, ex);
    return { success: false, error: 'Could not reach the server.' };
  }

  return parseAuthResponse(response, LogoutResponseSchema, 'logout', requestId);
}

export async function checkNotifications({
  accessToken,
  deviceId,
}: {
  deviceId: string;
  accessToken: Maybe<string>;
}): Promise<NotificationMessageV1Response> {
  const version = app.getVersion();
  const os = process.platform;
  const isPackaged = app.isPackaged;

  const response = await fetch(`${ENV.SERVER_URL}/desktop-app/v1/notifications?version=${version}&os=${os}&isPackaged=${isPackaged}`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      ...getDesktopRequestHeaders({ deviceId, accessToken }).headers,
    },
  });

  const fallbackResponse: NotificationMessageV1Response = {
    success: false,
    severity: 'normal',
    action: null,
    actionUrl: null,
    title: null,
    message: null,
  };

  const results = NotificationMessageV1ResponseSchema.safeParse(
    await response
      .json()
      .then((value) => value?.data)
      .catch(() => fallbackResponse),
  );

  return results.data || fallbackResponse;
}
