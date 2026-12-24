import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pgPool, stripeCustomerLockPool } from '../api-db-config';
import { logger } from '../api-logger';

vi.mock('pg', async () => {
  const { EventEmitter: PoolEventEmitter } = await import('node:events');
  return { Pool: class extends PoolEventEmitter {} };
});
vi.mock('@prisma/adapter-pg', () => ({ PrismaPg: class {} }));
vi.mock('@jetstream/prisma', () => ({ PrismaClient: class {} }));
vi.mock('../env-config', () => ({ ENV: {} }));
vi.mock('../api-logger', () => ({ logger: { error: vi.fn() } }));

describe.each([
  ['pgPool', pgPool],
  ['stripeCustomerLockPool', stripeCustomerLockPool],
])('%s', (_name, pool) => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(logger.error).mockClear();
  });

  it('keeps the process running when an idle client loses its connection', () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    pool.emit('error', new Error('terminating connection'), new EventEmitter() as never);

    expect(exitSpy).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('handles the error of a checked-out client that loses its connection', () => {
    const client = new EventEmitter();
    pool.emit('connect', client as never);

    // Throws when the client has no error listener
    expect(() => client.emit('error', new Error('connection lost'))).not.toThrow();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
