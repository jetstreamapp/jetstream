import type Dexie from 'dexie';

const DATABASE_GONE = 'MigrationDatabaseGone';

/**
 * When another tab deletes a database, Dexie closes the connection of this one and opens it again for the next request,
 * which would bring the database back: without what was in it, and after the user deleted the data of their account. A
 * connection that was open once, or was not meant to create anything, fails instead.
 */
export function refuseToRecreate(db: Dexie, { mayCreate, message }: { mayCreate: boolean; message: string }) {
  let isExpected = !mayCreate;
  // Only called for a database that is being created. What it throws takes that back.
  db.on('populate', () => {
    if (isExpected) {
      throw Object.assign(new Error(message), { name: DATABASE_GONE });
    }
  });
  db.on(
    'ready',
    () => {
      isExpected = true;
    },
    true,
  );
}

export function isDatabaseGone(ex: unknown): boolean {
  const { name, inner } = (ex ?? {}) as { name?: string; inner?: unknown };
  return name === DATABASE_GONE || (!!inner && inner !== ex && isDatabaseGone(inner));
}
