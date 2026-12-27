/**
 * Prisma 8 surfaces database failures as `SqlQueryError` / `SqlConnectionError` (identified by SQLSTATE) and its
 * own failures as errors with a dotted `code`. These guards check shapes rather than `instanceof` so that they
 * hold regardless of how many copies of the runtime packages are loaded.
 */
export interface SqlQueryError extends Error {
  kind: 'sql_query';
  sqlState?: string;
  constraint?: string;
  table?: string;
  column?: string;
  detail?: string;
}

export interface SqlConnectionError extends Error {
  kind: 'sql_connection';
  sqlState?: string;
}

export interface PrismaRuntimeError extends Error {
  code: string;
}

/** A write or lookup that had to match a row did not. Updates and deletes resolve to `null` instead of throwing. */
export class RecordNotFoundError extends Error {
  constructor(message = 'Record not found') {
    super(message);
    this.name = 'RecordNotFoundError';
  }
}

const PRISMA_ERROR_CODE = /^(CONTRACT|DRIVER|ORM|PLAN|RUNTIME)\./;

export function isSqlQueryError(error: unknown): error is SqlQueryError {
  return error instanceof Error && (error as SqlQueryError).kind === 'sql_query';
}

export function isSqlConnectionError(error: unknown): error is SqlConnectionError {
  return error instanceof Error && (error as SqlConnectionError).kind === 'sql_connection';
}

export function isPrismaRuntimeError(error: unknown): error is PrismaRuntimeError {
  return error instanceof Error && PRISMA_ERROR_CODE.test(String((error as PrismaRuntimeError).code));
}

export function isPrismaError(error: unknown): error is SqlQueryError | SqlConnectionError | PrismaRuntimeError | RecordNotFoundError {
  return isSqlQueryError(error) || isSqlConnectionError(error) || isPrismaRuntimeError(error) || error instanceof RecordNotFoundError;
}

function hasSqlState(error: unknown, ...sqlStates: string[]) {
  return isSqlQueryError(error) && !!error.sqlState && sqlStates.includes(error.sqlState);
}

export function isUniqueConstraintError(error: unknown): error is SqlQueryError {
  return hasSqlState(error, '23505');
}

export function isForeignKeyConstraintError(error: unknown): error is SqlQueryError {
  return hasSqlState(error, '23503');
}

export function isMissingColumnError(error: unknown): error is SqlQueryError {
  return hasSqlState(error, '42703');
}

/** Serialization failure or deadlock, safe to retry */
export function isWriteConflictError(error: unknown): error is SqlQueryError {
  return hasSqlState(error, '40001', '40P01');
}

export function isRecordNotFoundError(error: unknown): boolean {
  return error instanceof RecordNotFoundError || (isPrismaRuntimeError(error) && error.code === 'RUNTIME.NO_ROWS');
}

/**
 * For writes that must match a row, e.g. `requireRow(await query.where({ id }).updateFirst(data))`
 */
export function requireRow<Row>(row: Row | null | undefined, message?: string): Row {
  if (row === null || row === undefined) {
    throw new RecordNotFoundError(message);
  }
  return row;
}

/** `requireRow` for the count returned by `updateAndCount` / `deleteAndCount` */
export function requireAffected(count: number, message?: string) {
  if (count === 0) {
    throw new RecordNotFoundError(message);
  }
  return count;
}

/** The replacement for a database error message that may quote row values, or null when the message is safe */
export function getRedactedDatabaseMessage(error: unknown) {
  if (isPrismaRuntimeError(error)) {
    return `Database client error ${error.code}`;
  }
  // Postgres data exceptions (class 22) print the refused value, e.g. `invalid input syntax for type uuid: "..."`
  if (isSqlQueryError(error) && error.sqlState?.startsWith('22')) {
    return `Database data exception ${error.sqlState}`;
  }
  return null;
}

/**
 * Returns a copy of a database error that is safe to log: without `detail` and `cause`, which hold row values, and with
 * the message redacted when it quotes one. Other errors are returned as they are, apart from a database error nested in
 * their `cause` chain.
 */
export function toSafeDatabaseError(error: unknown, depth = 0): unknown {
  if (!(error instanceof Error) || depth > 5) {
    return error;
  }
  const isDatabaseError = isSqlQueryError(error) || isSqlConnectionError(error) || isPrismaRuntimeError(error);
  const cause = isDatabaseError ? undefined : toSafeDatabaseError(error.cause, depth + 1);
  if (!isDatabaseError && cause === error.cause) {
    return error;
  }

  // Wrappers often repeat the message of what they wrap
  const redacted = [error, error.cause]
    .map((source) => ({ source, message: getRedactedDatabaseMessage(source) }))
    .find(({ message }) => message);
  const originalMessage = redacted ? (redacted.source as Error).message : '';
  const redact = (text: string) => (originalMessage ? text.replaceAll(originalMessage, redacted?.message as string) : text);

  const safeError = new Error(redact(error.message), cause ? { cause } : undefined);
  safeError.name = error.name;
  safeError.stack = error.stack && redact(error.stack);

  const { code, sqlState, constraint, table, column, status } = error as Error & Record<string, unknown>;
  const context = Object.entries({ code, sqlState, constraint, table, column, status }).filter(([, value]) => value !== undefined);
  return Object.assign(safeError, Object.fromEntries(context));
}
