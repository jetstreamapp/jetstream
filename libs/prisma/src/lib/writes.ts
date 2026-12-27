import type { CreateInput } from '@prisma/orm-postgres/orm-client';
import type { Contract } from './contract/contract';
import { requireRow } from './errors';

/**
 * Upsert against a unique index. `upsert()` only accepts primary keys and unique constraints, and this database
 * enforces most uniqueness with unique indexes.
 *
 * @example
 * upsertOnUniqueIndex({
 *   insert: () => db.orm.public.UserPreference.createAll([data], { onConflict: 'skip', conflictOn: ['userId'] }),
 *   update: () => db.orm.public.UserPreference.where({ userId }).updateFirst(changes),
 * })
 */
export async function upsertOnUniqueIndex<Row>({
  insert,
  update,
}: {
  insert: () => PromiseLike<Row[]>;
  update: () => PromiseLike<Row | null>;
}): Promise<Row> {
  const [inserted] = await insert();
  return inserted ?? requireRow(await update());
}

/**
 * `User.hasPasswordSet` is a generated column, which the contract cannot express, so the create types demand it.
 * Postgres rejects a supplied value, this satisfies the types without sending one.
 */
export function userCreateData<Data extends Omit<CreateInput<Contract, 'User'>, 'hasPasswordSet'>>(data: Data) {
  return data as Data & { hasPasswordSet: boolean };
}

/**
 * List columns are typed as possibly null, and some with possibly null elements
 */
export function compactList<Item>(list: readonly (Item | null)[] | null | undefined): Item[] {
  return list?.filter((item): item is Item => item !== null) ?? [];
}

/**
 * Escapes user input used inside a `like` / `ilike` pattern, so that `%` and `_` match literally
 */
export function escapeLikePattern(value: string) {
  return value.replace(/[\\%_]/g, '\\$&');
}
