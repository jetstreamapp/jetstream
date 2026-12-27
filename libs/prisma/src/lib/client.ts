import type { SqlMiddleware } from '@prisma/orm-postgres/family-runtime';
import postgres, { type PostgresClient } from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import type { Contract } from './contract/contract';
import contractJson from './contract/contract.json';

export type DbClient = PostgresClient<Contract>;

export type TransactionClient = Parameters<Parameters<DbClient['transaction']>[0]>[0];

/**
 * The query surface shared by the client and a transaction, for functions that can run inside or outside of one
 */
export type DbExecutor = Pick<TransactionClient, 'orm' | 'sql' | 'raw' | 'query' | 'execute'>;

export interface PrismaClientOptions {
  url: string;
  /** Called with the SQL of every statement, without parameter values. A returned promise delays the statement. */
  onQuery?: (sql: string) => void | Promise<void>;
}

export function createPrismaClient({ url, onQuery }: PrismaClientOptions): DbClient {
  const middleware: SqlMiddleware[] = onQuery
    ? [{ name: 'query-log', familyId: 'sql', beforeEncode: async ({ sql }) => onQuery(sql) }]
    : [];

  return postgres({ contract: contractFromJson<Contract>(contractJson), url, middleware });
}
