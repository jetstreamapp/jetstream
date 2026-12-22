import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MfaEnrollment } from '../components/auth/MfaEnrollment';
import { useOtpEnrollment } from '../hooks/auth.hooks';
import { ENVIRONMENT } from '../utils/environment';

vi.mock('next/router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));

function EnrollmentForm() {
  const { submitEnrollmentData } = useOtpEnrollment(false);
  return (
    <MfaEnrollment
      csrfToken="csrf-token"
      otp2fa={{ imageUri: 'data:image/png;base64,', secretToken: 'secret' } as never}
      onSaveOtpFactor={submitEnrollmentData}
    />
  );
}

/** Submits the form and returns the location object the page navigates with */
async function enrollWithResponse({ ok, body }: { ok: boolean; body: unknown }) {
  const location = { ...window.location, href: '' } as Location;
  vi.spyOn(window, 'location', 'get').mockReturnValue(location);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok, json: () => Promise.resolve(body) }));
  render(<EnrollmentForm />);
  await userEvent.type(screen.getByLabelText('Verification Code'), '123456');
  await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
  return location;
}

describe('MFA enrollment', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('continues to the destination returned by the api', async () => {
    const redirectUrl = 'https://example.com/desktop-app/auth';

    const location = await enrollWithResponse({ ok: true, body: { data: { error: false, redirectUrl } } });

    await waitFor(() => expect(location.href).toBe(redirectUrl));
  });

  it('continues to the web app when the api returns no destination', async () => {
    const location = await enrollWithResponse({ ok: true, body: { data: { error: false } } });

    await waitFor(() => expect(location.href).toBe(ENVIRONMENT.CLIENT_URL));
  });

  it('stays on the page when the code is rejected', async () => {
    const location = await enrollWithResponse({ ok: false, body: { error: true, errorType: 'InvalidVerificationToken' } });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy());
    expect(location.href).toBe('');
  });
});
