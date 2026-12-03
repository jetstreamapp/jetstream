import { logger } from '@jetstream/shared/client-logger';
import { ERROR_TRACKER_DATA_COLLECTION } from '@jetstream/shared/constants';
import { INVALID_QUERY_LOCATOR_REGEX, redactSensitiveTelemetryData } from '@jetstream/shared/utils';
import { Environment, Stage, UserProfileUi } from '@jetstream/types';
import * as Sentry from '@sentry/react';
import { scrubErrorTrackerBreadcrumb, scrubErrorTrackerEvent } from './errorTracker.redaction';

type Severity = 'error' | 'warning' | 'fatal' | 'info';

const ignoredMessageSubstrings = [
  'expired access/refresh token',
  'socket hang up',
  'ResizeObserver loop completed',
  'ResizeObserver loop limit exceeded',
  '/js/monaco/vs/',
  'Session expired or invalid',
  'This session is not valid for use with the REST API',
  'There was an error reading one or more date fields in your file',
  'There was an error reading one or more time fields in your file',
  // Generic auth-failure fallback from responseErrorInterceptor when the backend returns 401/403 with no JSON body.
  // The frontend cannot fix these (expired/revoked session); user is shown an in-app error state.
  'An unknown error has occurred (HTTP 401)',
  'An unknown error has occurred (HTTP 403)',
  // dexie-observable's unload-time localStorage write for users at storage quota. The addon is no
  // longer used, but old bundles remain in the field.
  'Dexie.Observable/deadnode',
  // Salesforce Connect could not reach the customer's own external data source behind an external object (__x).
  // Only their admin can fix it, and the message embeds the external system's URL along with the query sent to it.
  'An error occurred while connecting to the external system',
];
// Expired/evicted Salesforce query cursor — the user must re-run their query; nothing to fix client-side.
// Shared with the UI so the "your query results expired" messaging and this ignore rule match the same errors.
const ignoredMessagePatterns = [INVALID_QUERY_LOCATOR_REGEX];
// 'DatabaseClosedError' matches the exception TYPE: the shared connection can be closed mid-session
// (e.g. another tab upgrading the schema). Every user-triggered read/write goes through `withReopenOnDatabaseClosed`, which
// reopens and retries, so anything still reaching here is residual and not actionable.
const ignoredExactMessages = new Set(['Canceled', 'ChunkLoadError', '(unknown)', 'DatabaseClosedError']);
// Firefox's wording when a web worker fails to load its script. Monaco starts its workers from blob: URLs, and some
// Firefox setups (extensions, proxies) block them; Monaco then runs that work on the main thread and the editor keeps
// working, so there is nothing to fix. It arrives twice: from the blob: script itself, and as the worker's ErrorEvent
// re-thrown from a setTimeout (whose stack only shows the error tracker).
const WORKER_LOAD_FAILURE_MESSAGE = 'NetworkError: A network error occurred.';
const extensionUrlPrefixes = ['chrome-extension://', 'moz-extension://', 'safari-web-extension://', 'safari-extension://'];

const PER_SESSION_MINUTE_LIMIT = 10;
const PER_SESSION_TOTAL_LIMIT = 20;

const rateLimitState: { minute: number[]; total: number } = { minute: [], total: 0 };

let initialized = false;
let optedOut = false;
let pendingUser: { id?: string; email?: string } | null | undefined;
let pendingTags: Record<string, string> = {};

interface InitOptions {
  dsn?: string | null;
  environment?: Environment | Stage;
  version?: string;
}

function isRateLimited(): boolean {
  const now = Date.now();
  rateLimitState.minute = rateLimitState.minute.filter((timestamp) => timestamp > now - 60_000);
  if (rateLimitState.total >= PER_SESSION_TOTAL_LIMIT || rateLimitState.minute.length >= PER_SESSION_MINUTE_LIMIT) {
    return true;
  }
  rateLimitState.minute.push(now);
  rateLimitState.total += 1;
  return false;
}

function isWorkerLoadFailure(event: Sentry.ErrorEvent): boolean {
  return (event.exception?.values ?? []).some(({ type, value, stacktrace }) => {
    if (!value?.includes(WORKER_LOAD_FAILURE_MESSAGE)) {
      return false;
    }
    return type === 'ErrorEvent' || !!stacktrace?.frames?.some(({ filename }) => filename?.startsWith('blob:'));
  });
}

/** Whether an error is known noise that is dropped instead of reported */
export function shouldIgnoreErrorEvent(event: Sentry.ErrorEvent): boolean {
  if (isWorkerLoadFailure(event)) {
    return true;
  }
  const candidates: string[] = [];
  if (event.message) {
    candidates.push(event.message);
  }
  for (const value of event.exception?.values ?? []) {
    if (value.value) {
      candidates.push(value.value);
    }
    if (value.type) {
      candidates.push(value.type);
    }
  }
  for (const candidate of candidates) {
    if (ignoredExactMessages.has(candidate)) {
      return true;
    }
    if (ignoredMessageSubstrings.some((needle) => candidate.includes(needle))) {
      return true;
    }
    if (ignoredMessagePatterns.some((pattern) => pattern.test(candidate))) {
      return true;
    }
  }
  const allFrames = event.exception?.values?.flatMap((exception) => exception.stacktrace?.frames ?? []) ?? [];
  if (allFrames.some((frame) => frame.filename?.includes('/js/monaco/vs/'))) {
    return true;
  }
  if (allFrames.some((frame) => extensionUrlPrefixes.some((prefix) => frame.filename?.startsWith(prefix)))) {
    return true;
  }
  return false;
}

/**
 * Initialize the error tracker. Safe to call multiple times — only the first call with a non-empty dsn does anything.
 * Call this once at app boot (e.g. AppInitializer) before any errors need to be reported.
 */
export function initErrorTracker(options: InitOptions): void {
  if (initialized || optedOut || !options.dsn || !options.environment) {
    return;
  }
  // Build-time kill switch (e.g. staging pen tests). Backend reads DISABLE_ERROR_REPORTING.
  if (import.meta.env.NX_PUBLIC_DISABLE_ERROR_REPORTING === 'true') {
    optedOut = true;
    return;
  }
  Sentry.init({
    dsn: options.dsn,
    release: options.version,
    environment: options.environment,
    dataCollection: ERROR_TRACKER_DATA_COLLECTION,
    tracesSampleRate: 0,
    beforeSend: (event) => {
      if (optedOut) {
        return null;
      }
      if (shouldIgnoreErrorEvent(event as Sentry.ErrorEvent)) {
        return null;
      }
      if (isRateLimited()) {
        return null;
      }
      // Last line of defense: strip urls/query strings, secret keys and oversized payloads from
      // everything attached to the event (extras, contexts, request data, breadcrumbs).
      return scrubErrorTrackerEvent(event);
    },
    beforeBreadcrumb: (breadcrumb) => scrubErrorTrackerBreadcrumb(breadcrumb),
  });
  initialized = true;
  if (pendingUser !== undefined) {
    Sentry.setUser(pendingUser);
  }
  Sentry.setTags(pendingTags);
}

/**
 * Attach tags to all subsequent error reports, so events can be filtered by them (e.g. which feature flags the user
 * has). Tags set before the tracker is initialized are applied when it is.
 */
export function setErrorTrackerTags(tags: Record<string, string>): void {
  pendingTags = { ...pendingTags, ...tags };
  if (!initialized || optedOut) {
    return;
  }
  Sentry.setTags(tags);
}

/**
 * Attach the current user to all subsequent error reports. Call once when the user profile loads.
 */
export function setErrorTrackerUser(userProfile: Pick<UserProfileUi, 'id' | 'email'> | null | undefined): void {
  if (optedOut) {
    return;
  }
  const user = userProfile ? { id: userProfile.id, email: userProfile.email } : null;
  pendingUser = user;
  if (!initialized) {
    return;
  }
  Sentry.setUser(user);
}

/**
 * Disable all reporting at runtime (e.g. user opts out of telemetry).
 */
export function setErrorTrackerOptOut(value: boolean): void {
  optedOut = value;
}

function capture(severity: Severity, messageOrError: unknown, extras: unknown[]): void {
  if (!initialized || optedOut) {
    return;
  }
  try {
    Sentry.withScope((scope) => {
      scope.setLevel(severity);
      const merged: Record<string, unknown> = {};
      let errorFromExtras: Error | undefined;
      for (const arg of extras) {
        if (arg instanceof Error) {
          errorFromExtras = errorFromExtras ?? arg;
        } else if (arg && typeof arg === 'object') {
          Object.assign(merged, arg as Record<string, unknown>);
        }
      }
      if (Object.keys(merged).length > 0) {
        scope.setExtras(redactSensitiveTelemetryData(merged));
      }
      if (messageOrError instanceof Error) {
        Sentry.captureException(messageOrError);
      } else if (errorFromExtras) {
        if (typeof messageOrError === 'string') {
          // Wrap so the description becomes the issue title in the tracker,
          // while preserving the original stack and cause chain.
          const wrapped = new Error(`${messageOrError}: ${errorFromExtras.message}`, { cause: errorFromExtras });
          wrapped.name = errorFromExtras.name;
          wrapped.stack = errorFromExtras.stack;
          Sentry.captureException(wrapped);
        } else {
          Sentry.captureException(errorFromExtras);
        }
      } else if (typeof messageOrError === 'string') {
        Sentry.captureMessage(messageOrError, severity);
      } else {
        Sentry.captureException(new Error(String(messageOrError)));
      }
    });
  } catch (ex) {
    logger.log('[ERROR_TRACKER] Failed to capture event', ex);
  }
}

export interface ErrorTracker {
  error: (messageOrError: unknown, ...extras: unknown[]) => void;
  warn: (messageOrError: unknown, ...extras: unknown[]) => void;
  critical: (messageOrError: unknown, ...extras: unknown[]) => void;
  info: (messageOrError: unknown, ...extras: unknown[]) => void;
}

export const tracker: ErrorTracker = {
  error: (messageOrError, ...extras) => capture('error', messageOrError, extras),
  warn: (messageOrError, ...extras) => capture('warning', messageOrError, extras),
  critical: (messageOrError, ...extras) => capture('fatal', messageOrError, extras),
  info: (messageOrError, ...extras) => capture('info', messageOrError, extras),
};
