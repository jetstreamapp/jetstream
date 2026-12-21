import { ExpiredVerificationToken, MissingEntitlement } from '@jetstream/auth/server';
import type express from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as userDb from '../../db/user.db';
import { redirectIfPendingVerificationMiddleware, verifyEntitlement } from '../route.middleware';

vi.mock('../../db/user.db', () => ({
  checkUserEntitlement: vi.fn(),
  findActiveTeamAccessProfile: vi.fn(),
}));

const mockCheckUserEntitlement = vi.mocked(userDb.checkUserEntitlement);

describe('verifyEntitlement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resolves req.externalAuth.user when req.session.user is absent and grants access when entitled', async () => {
    mockCheckUserEntitlement.mockResolvedValueOnce(true);
    const req = { externalAuth: { user: { id: 'ext-user-1' } }, session: {} } as unknown as express.Request;
    const res = { status: vi.fn() } as unknown as express.Response;
    const next = vi.fn();

    await verifyEntitlement('recordSync')(req, res, next);

    expect(mockCheckUserEntitlement).toHaveBeenCalledWith({ userId: 'ext-user-1', entitlement: 'recordSync' });
    expect(next).toHaveBeenCalledWith();
  });

  it('rejects with MissingEntitlement when externalAuth user lacks recordSync entitlement', async () => {
    mockCheckUserEntitlement.mockResolvedValueOnce(false);
    const req = { externalAuth: { user: { id: 'ext-user-2' } }, session: {} } as unknown as express.Request;
    const res = { status: vi.fn() } as unknown as express.Response;
    const next = vi.fn();

    await verifyEntitlement('recordSync')(req, res, next);

    expect(mockCheckUserEntitlement).toHaveBeenCalledWith({ userId: 'ext-user-2', entitlement: 'recordSync' });
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBeInstanceOf(MissingEntitlement);
  });

  it('falls back to req.session.user for browser requests', async () => {
    mockCheckUserEntitlement.mockResolvedValueOnce(true);
    const req = { session: { user: { id: 'browser-user-1' } } } as unknown as express.Request;
    const res = { status: vi.fn() } as unknown as express.Response;
    const next = vi.fn();

    await verifyEntitlement('recordSync')(req, res, next);

    expect(mockCheckUserEntitlement).toHaveBeenCalledWith({ userId: 'browser-user-1', entitlement: 'recordSync' });
    expect(next).toHaveBeenCalledWith();
  });
});

describe('redirectIfPendingVerificationMiddleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('destroys the session and returns immediately without redirecting when exp (ms) is in the past', async () => {
    const destroy = vi.fn((cb: () => void) => cb());
    const req = {
      session: {
        pendingVerification: [{ type: '2fa-otp', exp: Date.now() - 1000 }],
        destroy,
      },
      get: vi.fn(() => 'text/html'),
    } as unknown as express.Request;
    const res = { redirect: vi.fn() } as unknown as express.Response;
    const next = vi.fn();

    await redirectIfPendingVerificationMiddleware(req, res, next);

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(res.redirect).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBeInstanceOf(ExpiredVerificationToken);
  });

  it('redirects browser requests to /auth/verify when exp (ms) is still in the future', async () => {
    const destroy = vi.fn();
    const req = {
      session: {
        pendingVerification: [{ type: '2fa-otp', exp: Date.now() + 60_000 }],
        destroy,
      },
      get: vi.fn(() => 'text/html'),
    } as unknown as express.Request;
    const res = { redirect: vi.fn() } as unknown as express.Response;
    const next = vi.fn();

    await redirectIfPendingVerificationMiddleware(req, res, next);

    expect(destroy).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith(302, '/auth/verify');
    expect(next).not.toHaveBeenCalled();
  });
});
