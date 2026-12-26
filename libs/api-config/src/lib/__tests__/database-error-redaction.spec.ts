import { toSafeDatabaseError } from '@jetstream/prisma';
import { describe, expect, it } from 'vitest';

function databaseError(message: string, sqlState: string) {
  const cause = Object.assign(new Error(message), { detail: 'Key (email)=(person@example.com) already exists.' });
  return Object.assign(new Error(message, { cause }), {
    name: 'SqlQueryError',
    kind: 'sql_query',
    sqlState,
    constraint: 'user_email_key',
    detail: cause.detail,
  });
}

/** Everything a serializer could pick up, including the non-enumerable fields */
function everythingIn(error: unknown): string {
  if (!(error instanceof Error)) {
    return '';
  }
  return [error.message, error.stack, JSON.stringify(error), everythingIn(error.cause)].join('\n');
}

describe('toSafeDatabaseError', () => {
  it('drops the row values held in `detail` and `cause`', () => {
    const safeError = toSafeDatabaseError(databaseError('duplicate key value violates unique constraint "user_email_key"', '23505'));

    expect(everythingIn(safeError)).not.toContain('person@example.com');
    expect(safeError).toMatchObject({ name: 'SqlQueryError', sqlState: '23505', constraint: 'user_email_key' });
  });

  it('redacts a message that quotes the refused value', () => {
    const safeError = toSafeDatabaseError(databaseError('invalid input syntax for type uuid: "person@example.com"', '22P02'));

    expect(everythingIn(safeError)).not.toContain('person@example.com');
    expect(safeError).toMatchObject({ message: 'Database data exception 22P02' });
  });

  it('cleans a database error wrapped by another error', () => {
    const original = databaseError('invalid input syntax for type uuid: "person@example.com"', '22P02');

    const safeError = toSafeDatabaseError(new Error(original.message, { cause: original }));

    expect(everythingIn(safeError)).not.toContain('person@example.com');
  });

  it('returns other errors unchanged', () => {
    const error = new Error('Something else');

    expect(toSafeDatabaseError(error)).toBe(error);
  });
});
