import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ServerProcessUtils from '../server-process.utils';

const mocks = vi.hoisted(() => ({ endPool: vi.fn(), endLockPool: vi.fn() }));

vi.mock('@jetstream/api-config', () => ({
  ENV: {},
  logger: { info: vi.fn(), error: vi.fn() },
  prisma: {},
  pgPool: { end: mocks.endPool },
  stripeCustomerLockPool: { end: mocks.endLockPool },
}));
vi.mock('@jetstream/auth/server', () => ({ hashPassword: vi.fn(), pruneExpiredRecords: vi.fn() }));

describe('shutdownWorkerGracefully', () => {
  let shutdownWorkerGracefully: typeof ServerProcessUtils.shutdownWorkerGracefully;
  let finishClosing: () => void;
  const server = { close: vi.fn((callback: () => void) => (finishClosing = callback)) };
  const closeSocketConnections = vi.fn();
  const exit = vi.fn();

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    mocks.endPool.mockResolvedValue(undefined);
    mocks.endLockPool.mockResolvedValue(undefined);
    vi.spyOn(process, 'exit').mockImplementation(exit as never);
    ({ shutdownWorkerGracefully } = await import('../server-process.utils'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function shutdown() {
    shutdownWorkerGracefully(server as unknown as Server, closeSocketConnections);
  }

  it('closes the socket connections, then drains the pools once the server has closed', async () => {
    shutdown();
    expect(closeSocketConnections).toHaveBeenCalledTimes(1);
    expect(mocks.endPool).not.toHaveBeenCalled();

    finishClosing();
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.endPool).toHaveBeenCalledTimes(1);
    expect(mocks.endLockPool).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('exits before the 30 second limit of the primary when a request never finishes', () => {
    shutdown();
    vi.advanceTimersByTime(29_000);

    expect(exit).toHaveBeenCalledWith(1);
  });

  it('exits when the pools cannot be closed', async () => {
    mocks.endPool.mockRejectedValue(new Error('connection lost'));
    shutdown();
    finishClosing();
    await vi.advanceTimersByTimeAsync(0);

    expect(exit).toHaveBeenCalledWith(1);
  });

  it('ignores a repeated signal', () => {
    shutdown();
    shutdown();

    expect(server.close).toHaveBeenCalledTimes(1);
  });
});
