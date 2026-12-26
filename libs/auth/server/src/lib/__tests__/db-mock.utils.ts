import type { DbMock, ModelMock } from '@jetstream/prisma/testing';

/** Turns a `where` callback into plain data, e.g. `{ expiresAt: { gte: date } }`, so a test can assert on it */
export function describeFilter(filter: unknown): unknown {
  if (typeof filter !== 'function') {
    return filter;
  }
  const columns = new Proxy(
    {},
    {
      get: (_target, field: string) =>
        new Proxy({}, { get: (_operators, operator: string) => (value?: unknown) => ({ [field]: { [operator]: value } }) }),
    },
  );
  return filter(columns);
}

/** Every filter given to the model's `where`, in call order */
export function filtersOf(model: ModelMock) {
  return model.where.mock.calls.map(([filter]) => describeFilter(filter));
}

/** `with` adds optional filters, which the mock otherwise never runs */
export function applyOptionalFilters(model: ModelMock) {
  model.with.mockImplementation((addFilters: (query: ModelMock) => unknown) => addFilters(model) || model);
}

/** The raw SQL statements that were built, with a `?` in place of each bound value */
export function rawStatements(db: DbMock) {
  return db.raw.sql.mock.calls.map(([strings, ...values], index) => ({
    sql: (strings as TemplateStringsArray).join('?'),
    values: values as unknown[],
    order: db.raw.sql.mock.invocationCallOrder[index],
  }));
}
