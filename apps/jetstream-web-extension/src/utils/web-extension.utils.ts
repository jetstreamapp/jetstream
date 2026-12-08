import { logger } from '@jetstream/shared/client-logger';
import type { SalesforceOrgUi } from '@jetstream/types';
import { createRoot } from 'react-dom/client';
import browser from 'webextension-polyfill';
import { Message, MessageRequest, MessageResponse } from './extension.types';

type RequestResponseMap = {
  [K in Message as K['request']['message']]: K;
};

// Helper type to extract the appropriate response type based on a given request type
type ResponseForRequest<R> = R extends { message: infer M }
  ? M extends keyof RequestResponseMap
    ? RequestResponseMap[M]['response']
    : never
  : never;

const OBJECT_PAGE_REGEX = /\/lightning\/o\/[a-z0-9_]+\//i;

/**
 * Lightning record pages are `/lightning/r/<objectName>/<recordId>/<action>`. Both the object name and
 * the record id are captured positionally — searching the path for an id-shaped substring instead would
 * match the *object name* for anything with an API name of 18+ characters (OpportunityLineItem,
 * ServiceAppointment, OpportunityContactRole, …).
 */
const RECORD_PAGE_REGEX = /\/lightning\/r\/(?<objectName>[a-z0-9_]+)\/(?<recordId>[a-z0-9]{18}|[a-z0-9]{15})\/(?:view|edit)$/i;
/** Classic-style short URL, e.g. `/001D000000IqhSL`. */
const CLASSIC_RECORD_PAGE_REGEX = /^\/(?<recordId>[a-z0-9]{18}|[a-z0-9]{15})$/i;

function handleResponse<T>(response: MessageResponse<ResponseForRequest<T>>) {
  logger.log('RESPONSE', response);
  if (response.error) {
    throw new Error(response.error.message);
  }
  return response.data;
}

export function initAndRenderReact(
  content: Parameters<ReturnType<typeof createRoot>['render']>[0],
  { elementId = 'app-container' }: { elementId?: string } = { elementId: 'app-container' },
) {
  // Render
  const container = document.getElementById(elementId);
  if (!container) {
    throw new Error(`Container with id ${elementId} not found`);
  }
  const root = createRoot(container);
  root.render(content);
}

export async function sendMessage<T extends MessageRequest>(message: T): Promise<ResponseForRequest<T>> {
  try {
    return await browser.runtime.sendMessage<T, MessageResponse<ResponseForRequest<T>>>(message).then(handleResponse);
  } catch (error) {
    logger.error('Error sending message', error);
    throw error;
  }
}

// Anchored so a longer string that merely contains an id-shaped run is rejected.
const is15or18Digits = /^(?:[a-z0-9]{18}|[a-z0-9]{15})$/i;
const is18Digits = /^[a-z0-9]{18}$/i;

function isValidSalesforceRecordId(recordId?: string, allow15Char = true): boolean {
  const regex = allow15Char ? is15or18Digits : is18Digits;
  if (!recordId || !regex.test(recordId)) {
    return false;
  }
  if (recordId.length === 15 && allow15Char) {
    // no way to completely validate this
    return true;
  }
  const upperCaseToBit = (char: string) => (char.match(/[A-Z]/) ? '1' : '0');
  const binaryToSymbol = (digit: number) => (digit <= 25 ? String.fromCharCode(digit + 65) : String.fromCharCode(digit - 26 + 48));

  const parts = [
    recordId.slice(0, 5).split('').reverse().map(upperCaseToBit).join(''),
    recordId.slice(5, 10).split('').reverse().map(upperCaseToBit).join(''),
    recordId.slice(10, 15).split('').reverse().map(upperCaseToBit).join(''),
  ];

  const check = parts.map((str) => binaryToSymbol(parseInt(str, 2))).join('');

  return check === recordId.slice(-3);
}

export function getRecordPageRecordId(pathName: string) {
  if (!pathName) {
    return;
  }
  const match = RECORD_PAGE_REGEX.exec(pathName) ?? CLASSIC_RECORD_PAGE_REGEX.exec(pathName);
  const recordId = match?.groups?.recordId;
  if (!isValidSalesforceRecordId(recordId)) {
    return;
  }
  return recordId;
}

export function getRecordPageObject(pathName: string) {
  if (!pathName) {
    return;
  }
  if (OBJECT_PAGE_REGEX.test(pathName)) {
    const objectName = pathName.replace('/lightning/o/', '').split('/')[0];
    if (objectName) {
      return objectName;
    }
  }
  return RECORD_PAGE_REGEX.exec(pathName)?.groups?.objectName;
}

/**
 * The My Domain host holding the API-capable session for a Lightning or Setup page, e.g.
 * `acme--uat.sandbox.lightning.force.com` -> `acme--uat.sandbox.my.salesforce.com`.
 */
export function getMyDomainHostForPage(hostname: string): string | undefined {
  if (hostname.endsWith('.lightning.force.com')) {
    return hostname.replace(/\.lightning\.force\.com$/, '.my.salesforce.com');
  }
  if (hostname.endsWith('.my.salesforce-setup.com')) {
    return hostname.replace(/\.my\.salesforce-setup\.com$/, '.my.salesforce.com');
  }
  if (hostname.endsWith('.my.salesforce.com')) {
    return hostname;
  }
  return undefined;
}

const SALESFORCE_PAGE_DOMAINS = ['salesforce.com', 'salesforce-setup.com', 'force.com', 'visualforce.com', 'cloudforce.com'];

/** Pages the launcher can be opened from (pages without a My Domain mapping get recovery guidance). */
export function isSalesforcePageUrl(url: URL): boolean {
  return url.protocol === 'https:' && !url.port && SALESFORCE_PAGE_DOMAINS.some((domain) => url.hostname.endsWith(`.${domain}`));
}

/** The only hosts whose `sid` cookie is ever used for API calls. */
export function isMyDomainApiHost(hostname: string): boolean {
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.my\.salesforce\.com$/.test(hostname) && getMyDomainHostForPage(hostname) === hostname;
}

export function isApiSessionCookie(cookie: { domain: string; value: string; secure: boolean } | null, hostname: string): boolean {
  return !!cookie?.secure && cookie.domain.replace(/^\./, '') === hostname && !!cookie.value;
}

/**
 * The launching page's path, safe to hand to Salesforce as a `retURL`/`targetURL`. Anything that is not a
 * same-origin relative path (`//host` and `/\host` are protocol-relative) falls back to the root.
 */
export function getSafeSourcePath(path: string | null | undefined): string {
  if (!path?.startsWith('/') || /^\/[/\\]/.test(path)) {
    return '/';
  }
  return path;
}

// The in-page tools run on the Salesforce page itself, whose URL has no binding, so they set it from the service worker.
let pageSessionBinding: string | null = null;

export function setPageSessionBinding(binding: string | null) {
  pageSessionBinding = binding;
}

/** Preserve the session selected by the launcher when opening another extension tab. */
export function getJetstreamAppUrl(host: string, options: Record<string, string> = {}) {
  const url = new URL(browser.runtime.getURL('app.html'));
  url.search = new URLSearchParams({ host, ...options }).toString();
  const binding = pageSessionBinding ?? new URLSearchParams(window.location.search).get('sessionBinding');
  if (binding) {
    url.searchParams.set('sessionBinding', binding);
  }
  return url.href;
}

/**
 * Starts the Salesforce connection for an extension tab. A missing session is an error rather than a
 * silent no-op, so a page never runs without the account the launcher selected.
 */
export async function initializeOrgForHost(salesforceHost: string): Promise<SalesforceOrgUi> {
  const sessionInfo = await sendMessage({ message: 'GET_SESSION', data: { salesforceHost } });
  if (!sessionInfo) {
    throw new Error('Sign in to the corresponding Salesforce My Domain and open Jetstream again.');
  }
  const { org } = await sendMessage({ message: 'INIT_ORG', data: { sessionInfo } });
  return org;
}
