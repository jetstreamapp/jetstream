import { createDbMock, type ModelMock } from '@jetstream/prisma/testing';

// Specs load this through a relative dynamic import: a dynamic `@jetstream/*` import marks the library as lazy-loaded to
// the module boundary lint rule, which then rejects every static import of it
export { createDbMock };

/**
 * A stand-in for the model accessor handed to `where` callbacks, so a filter such as `(row) => row.userId.eq(id)` can
 * be asserted as `{ userId: { eq: id } }`. Specs that build filters with `and` / `or` / `not` also have to replace
 * those combinators, which only accept real expressions.
 */
export const recordingRow: any = new Proxy(
  {},
  {
    get: (_row, field: string) =>
      new Proxy(
        {},
        {
          // Relation filters such as `some` and `none` take a callback of their own
          get: (_field, operator: string) => (value?: unknown) => ({
            [field]: { [operator]: typeof value === 'function' ? value(recordingRow) : value },
          }),
        },
      ),
  },
);

/** Every filter passed to `where` on a mocked model, in call order, with callbacks evaluated into plain objects */
export function getFilters(model: ModelMock) {
  return model.where.mock.calls.map(([filter]) => (typeof filter === 'function' ? filter(recordingRow) : filter));
}

/** The nested query an `include` of a relation on a mocked model was refined into, for asserting what it reads */
export function getIncluded(model: ModelMock, relation: string): ModelMock {
  const includeCall = model.include.mock.calls.find(([name]) => name === relation);
  if (!includeCall) {
    throw new Error(`The query does not include ${relation}`);
  }
  const relationQuery = createDbMock().orm.public[relation];
  includeCall[1]?.(relationQuery);
  return relationQuery;
}
