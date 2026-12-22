import { Prisma, PrismaClient } from '@jetstream/prisma';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { logger } from './api-logger';
import { ENV } from './env-config';

const log: Array<Prisma.LogLevel | Prisma.LogDefinition> = ['info'];

if (ENV.PRISMA_DEBUG) {
  log.push('query');
}

const adapter = new PrismaPg({
  connectionString: process.env.JETSTREAM_POSTGRES_DBURI,
});

export const prisma = new PrismaClient({
  log,
  adapter,
});

export const pgPool = new Pool({
  connectionString: ENV.JETSTREAM_POSTGRES_DBURI,
  connectionTimeoutMillis: 2000,
  idleTimeoutMillis: 30000,
});

pgPool.on('connect', (client) => {
  client.on('error', (err) => {
    logger.error({ err }, '[DB][CLIENT][ERROR] Unexpected error on client.');
  });
});

pgPool.on('error', (err) => {
  // The pool has already dropped this client and opens a new one on demand
  logger.error({ err }, '[DB][POOL][ERROR] Unexpected error on idle client.');
});

/**
 * Holds Stripe customer locks open across Stripe network calls (see `withStripeCustomerOwner`). Kept apart from
 * `pgPool`, which also backs sessions and rate limiting, so a slow Stripe can only exhaust billing operations.
 */
export const stripeCustomerLockPool = new Pool({
  connectionString: ENV.JETSTREAM_POSTGRES_DBURI,
  max: 5,
  connectionTimeoutMillis: 2000,
  idleTimeoutMillis: 30000,
});

// Without a listener, losing the connection of a checked-out client is an uncaught exception
stripeCustomerLockPool.on('connect', (client) => {
  client.on('error', (err) => {
    logger.error({ err }, '[DB][STRIPE LOCK CLIENT][ERROR] Unexpected error on client.');
  });
});

stripeCustomerLockPool.on('error', (err) => {
  logger.error({ err }, '[DB][STRIPE LOCK POOL][ERROR] Unexpected error on idle client.');
});
