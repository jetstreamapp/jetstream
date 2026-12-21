import { afterEach, describe, expect, it, vi } from 'vitest';
import { notifySessionsRevoked, onSessionsRevoked } from '../session-revocation';

const loggerMock = vi.hoisted(() => ({ error: vi.fn() }));
const hashSessionIdMock = vi.hoisted(() => vi.fn((sid: string | undefined) => (sid ? `hash-${sid.length}` : undefined)));

vi.mock('@jetstream/api-config', () => ({
  logger: loggerMock,
  hashSessionId: hashSessionIdMock,
}));

describe('session revocation hook', () => {
  const unsubscribers: Array<() => void> = [];

  afterEach(() => {
    unsubscribers.splice(0).forEach((unsubscribe) => unsubscribe());
    vi.clearAllMocks();
  });

  it('delivers every revocation to every registered listener', () => {
    const first = vi.fn();
    const second = vi.fn();
    unsubscribers.push(onSessionsRevoked(first), onSessionsRevoked(second));

    notifySessionsRevoked({ type: 'session', sessionId: 'sid-1' });
    notifySessionsRevoked({ type: 'user', userId: 'user-1', exceptSessionId: 'sid-2' });
    notifySessionsRevoked({ type: 'device', userId: 'user-1', deviceId: 'dev-1' });

    expect(first).toHaveBeenCalledTimes(3);
    expect(second).toHaveBeenNthCalledWith(1, { type: 'session', sessionId: 'sid-1' });
    expect(second).toHaveBeenNthCalledWith(2, { type: 'user', userId: 'user-1', exceptSessionId: 'sid-2' });
    expect(second).toHaveBeenNthCalledWith(3, { type: 'device', userId: 'user-1', deviceId: 'dev-1' });
  });

  it('stops delivering once a listener unsubscribes', () => {
    const listener = vi.fn();
    const unsubscribe = onSessionsRevoked(listener);

    unsubscribe();
    notifySessionsRevoked({ type: 'session', sessionId: 'sid-1' });

    expect(listener).not.toHaveBeenCalled();
  });

  it('isolates a failing listener so the revocation still completes and hashes session ids in error logs', () => {
    const failing = vi.fn(() => {
      throw new Error('socket server down');
    });
    const healthy = vi.fn();
    unsubscribers.push(onSessionsRevoked(failing), onSessionsRevoked(healthy));

    expect(() => notifySessionsRevoked({ type: 'session', sessionId: 'secret-sid-1' })).not.toThrow();
    expect(() => notifySessionsRevoked({ type: 'user', userId: 'user-1', exceptSessionId: 'secret-sid-2' })).not.toThrow();

    expect(healthy).toHaveBeenCalledTimes(2);
    expect(loggerMock.error).toHaveBeenCalledTimes(2);
    expect(loggerMock.error).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ event: { type: 'session', sessionIdHash: 'hash-12' } }),
      '[AUTH] Session revocation listener failed',
    );
    expect(loggerMock.error).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ event: { type: 'user', userId: 'user-1', exceptSessionIdHash: 'hash-12' } }),
      '[AUTH] Session revocation listener failed',
    );
    expect(JSON.stringify(loggerMock.error.mock.calls)).not.toContain('secret-sid-1');
    expect(JSON.stringify(loggerMock.error.mock.calls)).not.toContain('secret-sid-2');
  });
});
