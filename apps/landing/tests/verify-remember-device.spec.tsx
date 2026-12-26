import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VerifyEmailOr2fa } from '../components/auth/VerifyEmailOr2fa';

const routerMock = vi.hoisted(() => ({ push: vi.fn() }));

vi.mock('next/router', () => ({
  useRouter: () => routerMock,
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));

describe('Verification page remember device option', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    { canRememberDevice: true, submitted: 'true' },
    { canRememberDevice: false, submitted: 'false' },
  ])('submits rememberDevice=$submitted when canRememberDevice is $canRememberDevice', async ({ canRememberDevice, submitted }) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ data: { error: false, redirect: '/auth/mfa-enroll' } }) });
    vi.stubGlobal('fetch', fetchMock);

    render(<VerifyEmailOr2fa csrfToken="csrf-token" pendingVerifications={['2fa-email']} canRememberDevice={canRememberDevice} />);
    expect(!!screen.queryByLabelText('Remember this device')).toBe(canRememberDevice);

    await userEvent.type(screen.getByLabelText('Verification Code'), '123456');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));

    await waitFor(() => expect(routerMock.push).toHaveBeenCalledWith('/auth/mfa-enroll'));
    expect(new URLSearchParams(fetchMock.mock.calls[0][1].body).get('rememberDevice')).toBe(submitted);
  });
});
