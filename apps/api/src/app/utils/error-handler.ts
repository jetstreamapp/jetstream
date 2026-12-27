import { logger } from '@jetstream/api-config';
import { StepUpAuthRequiredError } from '@jetstream/auth/server';
import { isPrismaError } from '@jetstream/prisma';
import { ApiRequestError } from '@jetstream/salesforce-api';
import { ERROR_MESSAGES } from '@jetstream/shared/constants';
import z, { ZodError } from 'zod';

function initStatus(data: unknown, fallback: number) {
  if (data && typeof data === 'object' && 'status' in data && typeof data.status === 'number') {
    return data.status;
  }
  return fallback;
}

export function isKnownError(error: unknown) {
  return (
    error instanceof UserFacingError ||
    error instanceof AuthenticationError ||
    error instanceof NotFoundError ||
    error instanceof NotAllowedError ||
    // Forwarded as-is so the response handler can emit the 403 step-up prompt rather than having it
    // rewrapped as a generic UserFacingError, which would lose the errorType the client keys on.
    error instanceof StepUpAuthRequiredError ||
    isPrismaError(error)
  );
}

/**
 * Structured context carried by errors thrown from shared libraries, read the same way `initStatus`
 * reads `status` so this handler never has to import each library's error class. Surfaced as
 * `additionalData` so the client can key on it (e.g. a seat-limit rejection is a 400 with `{ code, kind, seats }`).
 */
function getAdditionalDataFromError(error: Error): Record<string, unknown> | undefined {
  if ('additionalData' in error && error.additionalData && typeof error.additionalData === 'object') {
    return error.additionalData as Record<string, unknown>;
  }
  return undefined;
}

const DATABASE_ERROR_NAME_REGEX = /^(PrismaClient\w*Error|DriverAdapterError)$/;
/** pg and pg-pool report a lost or timed out connection as a plain error with no code */
const DATABASE_CONNECTION_MESSAGE_REGEX = /^(Connection terminated|timeout exceeded when trying to connect)/;

/**
 * Whether an error came from Prisma, the Postgres driver or the connection to it. `isPrismaError` only knows the query
 * errors, so this also covers initialization errors and errors raised by the driver itself.
 */
export function isDatabaseError(error: unknown): error is Error {
  if (!(error instanceof Error)) {
    return false;
  }
  const { code, severity, syscall } = error as { code?: unknown; severity?: unknown; syscall?: unknown };
  return (
    DATABASE_ERROR_NAME_REGEX.test(error.name) ||
    // Postgres errors carry a SQLSTATE code and a severity
    (typeof code === 'string' && typeof severity === 'string') ||
    DATABASE_CONNECTION_MESSAGE_REGEX.test(error.message) ||
    // A host that could not be reached or resolved. Salesforce is called with fetch, which reports this differently, but
    // an unresolved Salesforce domain is a known connection error with its own handling.
    syscall === 'connect' ||
    (syscall === 'getaddrinfo' && !ERROR_MESSAGES.SFDC_ORG_DOES_NOT_EXIST.test(error.message))
  );
}

/** Built-in errors the runtime throws for bugs in our own code. Errors written for the user are plain or custom errors. */
const PROGRAMMING_ERROR_CLASSES = [TypeError, ReferenceError, RangeError, SyntaxError, EvalError, AggregateError];

/**
 * Whether an error describes a failure inside the server (a bug, the file system, the network or the database) instead of
 * something the user can act on. Errors from Salesforce and errors our own code throws with a message are not internal.
 */
function isInternalError(error: unknown): error is Error {
  if (isDatabaseError(error)) {
    return true;
  }
  if (!(error instanceof Error)) {
    return false;
  }
  const { code, syscall } = error as { code?: unknown; syscall?: unknown };
  // Known Salesforce connection error with its own handling, see `isDatabaseError`
  if (ERROR_MESSAGES.SFDC_ORG_DOES_NOT_EXIST.test(error.message)) {
    return false;
  }
  // `new URL()` throws this for a URL the user entered, and its message is always just "Invalid URL"
  if (code === 'ERR_INVALID_URL') {
    return false;
  }
  return typeof syscall === 'string' || PROGRAMMING_ERROR_CLASSES.some((errorClass) => error instanceof errorClass);
}

/** Turn anything thrown into an error the response handler knows how to present, the same way `createRoute` does */
export function toKnownError(error: unknown) {
  return isKnownError(error) ? error : new UserFacingError(error as Error);
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export class UserFacingError extends Error {
  readonly status: number;
  /**
   * This data is propagated so that response can include the http status code
   */
  readonly apiRequestError?: ApiRequestError;
  /**
   * Set when this wraps an error that was not written for the user, such as a database error or a TypeError. The original
   * is kept for the server log, the response handler sends a generic message to the client.
   */
  readonly internalError?: Error;
  /**
   * additionalData will be included in http response
   */
  readonly additionalData?: any;
  constructor(message: string | Error | ZodError, additionalData?: any) {
    if (message instanceof ZodError) {
      const formattedMessage = `Data validation error: ${Object.entries(z.flattenError(message).fieldErrors)
        .map(([field, issue]) => `'${field}' ${issue}.`)
        .join(' ')}`;
      super(formattedMessage);

      this.additionalData = z.treeifyError(message);
      this.name = 'Validation Error';
      this.stack = message.stack;
    } else if (message instanceof Error) {
      if (message.message.startsWith('<?xml')) {
        logger.warn({ message: message.message }, '[XML ERROR]');
        message.message = 'An unexpected error has occurred';
      }
      super(message.message);
      this.additionalData = additionalData ?? getAdditionalDataFromError(message);
      this.name = message.name;
      this.stack = message.stack;
    } else {
      if (message.startsWith('<?xml')) {
        logger.warn({ message }, '[XML ERROR]');
        message = 'An unexpected error has occurred';
      }
      super(message);
      this.additionalData = additionalData;
    }

    this.status = initStatus(message, 400);

    if (message instanceof ApiRequestError) {
      this.apiRequestError = message;
    }

    if (message instanceof UserFacingError) {
      this.internalError = message.internalError;
    } else if (isInternalError(message)) {
      this.internalError = message;
    }
  }
}

export class AuthenticationError extends Error {
  readonly status: number;
  readonly additionalData?: any;
  skipLogout: boolean;
  constructor(message: string | Error, additionalData?: any) {
    if (message instanceof Error) {
      super(message.message);
      this.name = message.name;
      this.stack = message.stack;
    } else {
      super(message);
    }
    this.status = initStatus(message, 401);
    this.additionalData = additionalData;
    this.skipLogout = Boolean(additionalData?.skipLogout ?? false);
  }
}

export class NotFoundError extends Error {
  readonly status: number;
  readonly additionalData?: any;
  constructor(message: string | Error, additionalData?: any) {
    if (message instanceof Error) {
      super(message.message);
      this.name = message.name;
      this.stack = message.stack;
    } else {
      super(message);
    }
    this.status = initStatus(message, 404);
    this.additionalData = additionalData;
  }
}

export class NotAllowedError extends Error {
  readonly status: number;
  readonly additionalData?: any;
  constructor(message: string | Error, additionalData?: any) {
    logger.warn({ message, additionalData }, '[ROUTE NOT ALLOWED]');
    if (message instanceof Error) {
      super(message.message);
      this.name = message.name;
      this.stack = message.stack;
    } else {
      super(message);
    }
    this.status = initStatus(message, 403);
    this.additionalData = additionalData;
  }
}

/** A dependency such as the database failed, so the request was never evaluated. Clients should retry it, not treat it as rejected. */
export class ServiceUnavailableError extends Error {
  readonly status = 503;
}
