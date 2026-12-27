import type { DbExecutor, TransactionClient } from '@jetstream/prisma';
import type { PoolClient } from 'pg';
import { prisma, stripeCustomerLockPool } from './api-db-config';
import { logger } from './api-logger';

export type StripeBillingOwner = { userId: string; teamId?: never } | { teamId: string; userId?: never };

type StripeCustomerOwnerRow = { userId: string | null; teamId: string | null };

export interface StripeCustomerOwnerOptions {
  /** Also accept a customer no billing account has claimed yet (e.g. a checkout for a brand new customer) */
  allowUnclaimed?: boolean;
}

/**
 * How long a caller waits for another holder of the same customer's lock before failing. The holder may be in the
 * middle of a few Stripe calls, so this is generous, but bounded so waiters cannot pile up behind a stalled request.
 */
const STRIPE_CUSTOMER_LOCK_TIMEOUT = '30s';

export class StripeCustomerOwnershipError extends Error {
  constructor() {
    super('Stripe customer ownership does not match the billing account. Contact support to reconcile billing.');
  }
}

// Every lock below (and the triggers in the `stripe_customer_owner` migration) uses namespace 193741, keep them in sync.
export async function lockStripeCustomer(tx: TransactionClient, customerId: string) {
  // The triggers on both billing tables take this same lock, including for an unclaimed customer.
  // `count(*)` because pg_advisory_xact_lock returns void, which no codec decodes
  await tx.query(
    tx.raw.sql`SELECT count(*)::int AS "locked" FROM pg_advisory_xact_lock(hashtextextended(${customerId}, 193741))`
      .returnsRow({ locked: 'pg/int4@1' })
      .build(),
  );
}

function verifyOwner(owner: StripeCustomerOwnerRow | null | undefined, expected: StripeBillingOwner, { allowUnclaimed = false } = {}) {
  const isAuthorized = owner ? owner.userId === (expected.userId ?? null) && owner.teamId === (expected.teamId ?? null) : allowUnclaimed;
  if (!isAuthorized) {
    throw new StripeCustomerOwnershipError();
  }
}

export async function assertStripeCustomerOwner(
  customerId: string,
  expected: StripeBillingOwner,
  { allowUnclaimed, db = prisma }: StripeCustomerOwnerOptions & { db?: DbExecutor } = {},
) {
  const owner = await db.orm.public.StripeCustomerOwner.first({ customerId });
  verifyOwner(owner, expected, { allowUnclaimed });
}

/**
 * Locks the customer and hands the operation its current owner row (null when unclaimed), for callers that branch on
 * who owns the customer. Local writes share the transaction, so the owner cannot change before they commit.
 */
export function withLockedStripeCustomer<T>(
  customerId: string,
  operation: (tx: TransactionClient, owner: StripeCustomerOwnerRow | null) => Promise<T>,
) {
  return prisma.transaction(async (tx) => {
    await lockStripeCustomer(tx, customerId);
    const owner = await tx.orm.public.StripeCustomerOwner.first({ customerId });
    return operation(tx, owner);
  });
}

/** Local writes share this transaction with the ownership check. */
export function withStripeCustomerOwnerTransaction<T>(
  customerId: string,
  expected: StripeBillingOwner,
  operation: (tx: TransactionClient) => Promise<T>,
) {
  return withLockedStripeCustomer(customerId, (tx, owner) => {
    verifyOwner(owner, expected);
    return operation(tx);
  });
}

/** Stripe retries can outlive Prisma's interactive transaction timeout. Hold a transaction-scoped
 * lock on one checked-out pg connection until the remote operation settles; dropping the
 * connection also releases the lock. The connection comes from a pool of its own, so slow Stripe
 * calls cannot starve sessions or rate limiting. Keep database mutations outside this callback. */
export async function withStripeCustomerOwner<T>(
  customerId: string,
  expected: StripeBillingOwner,
  operation: () => Promise<T>,
  options: StripeCustomerOwnerOptions = {},
) {
  return withStripeLockTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 193741))', [customerId]);
    // Separate statement so a waiter sees the ownership committed by the previous lock holder.
    const owner = await client.query<StripeCustomerOwnerRow>(
      'SELECT "userId", "teamId" FROM stripe_customer_owner WHERE "customerId" = $1',
      [customerId],
    );
    verifyOwner(owner.rows[0], expected, options);
    return operation();
  });
}

/**
 * Serializes a team's Stripe seat changes. Unlike the team row lock (`withTeamLock`), this advisory lock is
 * meant to be held across Stripe calls, so it lives on its own connection outside any Prisma transaction.
 *
 * Lock order: this advisory lock, then the team row, then the `login_configuration` row. Never take this one
 * while holding a row lock.
 *
 * A seat commit re-syncs billing data, which takes the customer ownership lock on another connection, so this
 * uses a separate namespace and never waits on itself.
 */
export function withTeamStripeSeatMutationLock<T>(teamId: string, operation: () => Promise<T>) {
  return withStripeLockTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 193742))', [teamId.toLowerCase()]);
    return operation();
  });
}

async function withStripeLockTransaction<T>(operation: (client: PoolClient) => Promise<T>) {
  const client = await stripeCustomerLockPool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '${STRIPE_CUSTOMER_LOCK_TIMEOUT}'`);
    const result = await operation(client);
    try {
      await client.query('COMMIT');
    } catch (err) {
      // Nothing is written on this connection: it only holds the advisory lock. The operation, and any Stripe
      // call in it, already succeeded, so a connection lost while it ran must not turn that into a failure
      // the caller would retry. Discarding the connection releases the lock.
      discard = true;
      logger.warn({ err }, '[STRIPE][LOCK] Unable to commit the lock transaction after the operation completed');
    }
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw err;
  } finally {
    client.release(discard);
  }
}
