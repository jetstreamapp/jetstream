import { ensureBoolean } from '@jetstream/shared/utils';
import { getSalesforceOauthClient, type AddOrgError, type SalesforceOrgUi } from '@jetstream/types';
import isString from 'lodash/isString';

/** Fields the server always includes in the org it posts back from the OAuth popup */
const REQUIRED_ORG_STRING_FIELDS: (keyof SalesforceOrgUi)[] = [
  'uniqueId',
  'label',
  'instanceUrl',
  'loginUrl',
  'username',
  'organizationId',
];

export type AddOrgMessage = { type: 'org'; org: SalesforceOrgUi } | { type: 'error'; error: AddOrgError };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isSalesforceOrgPayload(value: unknown): value is SalesforceOrgUi {
  if (!isPlainObject(value)) {
    return false;
  }
  return REQUIRED_ORG_STRING_FIELDS.every((field) => isString(value[field]) && value[field] !== '');
}

function getAddOrgError(value: unknown): AddOrgError | null {
  if (!isPlainObject(value) || !isString(value.error) || !value.error) {
    return null;
  }
  return {
    error: value.error,
    message: isString(value.message) ? value.message : null,
    oauthClient: isString(value.oauthClient) ? getSalesforceOauthClient(value.oauthClient) : null,
  };
}

/**
 * Validate a `message` event received while the "add org" popup is open and return the org or the error it carries.
 *
 * The popup finishes on `${serverUrl}/oauth-link/`, which posts a JSON string back to `window.opener`: either the
 * org, or an object with an `error` (and the `oauthClient` that was attempted) for failures the dialog can act on.
 * A message only counts when it comes from that origin and from the popup window itself. Everything else yields
 * `null` and must be ignored.
 */
export function parseAddOrgMessage(
  event: Pick<MessageEvent, 'data' | 'origin' | 'source'>,
  expectedOrigin: string,
  popupWindow: Window | null | undefined,
): AddOrgMessage | null {
  if (event.origin !== expectedOrigin) {
    return null;
  }
  if (!popupWindow || event.source !== popupWindow) {
    return null;
  }
  if (!isString(event.data)) {
    return null;
  }
  try {
    const payload: unknown = JSON.parse(event.data);
    if (isSalesforceOrgPayload(payload)) {
      payload.orgIsSandbox = ensureBoolean(payload.orgIsSandbox);
      return { type: 'org', org: payload };
    }
    const error = getAddOrgError(payload);
    if (error) {
      return { type: 'error', error };
    }
    return null;
  } catch {
    return null;
  }
}
