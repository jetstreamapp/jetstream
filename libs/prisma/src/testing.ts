import { vi, type Mock } from 'vitest';

const TERMINAL_METHODS = [
  'aggregate',
  'all',
  'create',
  'createAll',
  'createAndCount',
  'deleteAll',
  'deleteAndCount',
  'deleteFirst',
  'first',
  'firstOrThrow',
  'fragment',
  'updateAll',
  'updateAndCount',
  'updateFirst',
  'upsert',
] as const;

const CHAIN_METHODS = [
  'cursor',
  'distinct',
  'forNoKeyUpdate',
  'forUpdate',
  'groupBy',
  'include',
  'limit',
  'offset',
  'orderBy',
  'select',
  'where',
  'with',
] as const;

export type ModelMock = Record<(typeof TERMINAL_METHODS)[number] | (typeof CHAIN_METHODS)[number], Mock>;

function createModelMock() {
  const model = {} as ModelMock;
  CHAIN_METHODS.forEach((method) => (model[method] = vi.fn(() => model)));
  TERMINAL_METHODS.forEach((method) => (model[method] = vi.fn()));
  return model;
}

/**
 * A stand-in for the database client in unit tests. Every chain method returns the model itself and each model is
 * created on first access, so a test only has to stub the method that ends the query:
 *
 * `dbMock.orm.public.Team.first.mockResolvedValue(team)`
 *
 * `transaction` runs its callback against the same mock.
 */
export interface DbMock {
  orm: { public: Record<string, ModelMock> };
  raw: { sql: Mock };
  query: Mock;
  execute: Mock;
  transaction: Mock;
}

export function createDbMock(): DbMock {
  const models: Record<string, ModelMock> = {};
  const publicModels = new Proxy(models, {
    get: (target, name: string) => (target[name] ??= createModelMock()),
  });
  const rawQuery = { returnsRow: vi.fn(() => rawQuery), affectedCount: vi.fn(() => rawQuery), build: vi.fn(() => ({})) };

  const db: DbMock = {
    orm: { public: publicModels },
    raw: { sql: vi.fn(() => rawQuery) },
    query: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(async (callback: (tx: unknown) => unknown): Promise<unknown> => callback(db)),
  };

  return db;
}
