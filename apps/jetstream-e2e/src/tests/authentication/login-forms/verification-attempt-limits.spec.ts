import { MAX_VERIFICATION_ATTEMPTS } from '@jetstream/auth/server';
import { ACCOUNT_LOCKOUT_DURATION_MINUTES, MAX_FAILED_LOGIN_ATTEMPTS } from '@jetstream/shared/utils';
import { getPasswordResetToken, getUserLockoutState, getUserSessionsByEmail, hasPasswordResetToken } from '@jetstream/test/e2e-utils';
import { expect, test } from '../../../fixtures/fixtures';

test.describe.configure({ mode: 'parallel' });

// Reset storage state for this file to avoid being authenticated
test.use({ storageState: { cookies: [], origins: [] } });

const BAD_CODE = '000000';
const BAD_RESET_TOKEN = '00000000-0000-0000-0000-000000000000';

const invalidVerificationMessage = 'Your verification token is invalid.';
const tooManyVerificationAttemptsMessage = 'Too many incorrect attempts. Please sign in again to request a new code.';
const invalidResetTokenMessage = 'Your reset token is invalid, Restart the reset process.';

test.describe('Verification attempt limits', () => {
  test.beforeEach(async ({ page, authenticationPage }) => {
    await page.goto('/');
  });

  test('Destroys session after MAX failed codes on /auth/verify', async ({ page, authenticationPage }) => {
    const { email } = await authenticationPage.signUpWithoutEmailVerification();

    // Sanity check: a pending verification exists for this user
    const sessionsBefore = await getUserSessionsByEmail(email);
    const pendingBefore = sessionsBefore.find((session) => session.pendingVerification?.length)?.pendingVerification || [];
    expect(pendingBefore.length).toBeGreaterThan(0);

    // Submit MAX-1 bad codes — each should show the generic invalid-token message.
    for (let attempt = 1; attempt < MAX_VERIFICATION_ATTEMPTS; attempt++) {
      await authenticationPage.verificationCodeInput.fill(BAD_CODE);
      await authenticationPage.continueButton.click();
      await expect(page.getByText(invalidVerificationMessage)).toBeVisible();
    }

    // Final attempt trips the session-scoped budget: session is destroyed and the user is bounced
    // to the login page with the lockout message preserved as a query param. The redirect matters
    // because a refresh on /auth/verify would silently lose the error context.
    await authenticationPage.verificationCodeInput.fill(BAD_CODE);
    await authenticationPage.continueButton.click();
    await page.waitForURL(/\/auth\/login.*[?&]error=TooManyVerificationAttempts/);
    await expect(page.getByText(tooManyVerificationAttemptsMessage)).toBeVisible();

    // Session should no longer carry a pendingVerification for this user.
    const sessionsAfter = await getUserSessionsByEmail(email);
    const pendingAfter = sessionsAfter.flatMap((session) => session.pendingVerification || []);
    expect(pendingAfter).toHaveLength(0);
  });

  test('Resending a verification code resets the attempt counter', async ({ page, authenticationPage }) => {
    await authenticationPage.signUpWithoutEmailVerification();

    // Burn MAX-1 attempts — one more would lock out the session.
    for (let attempt = 1; attempt < MAX_VERIFICATION_ATTEMPTS; attempt++) {
      await authenticationPage.verificationCodeInput.fill(BAD_CODE);
      await authenticationPage.continueButton.click();
      await expect(page.getByText(invalidVerificationMessage)).toBeVisible();
    }

    // Resend should reset pendingVerificationAttempts back to 0. The resend CTA hides itself
    // after a successful send (the component's hasResent state gates the form) — we use that
    // as the signal that the request completed.
    const resendButton = page.getByRole('button', { name: 'Send a new code' });
    await resendButton.click();
    await expect(resendButton).toBeHidden();

    // The next bad code should still show the generic message — not the lockout — because
    // the counter was reset. Previously this attempt would have been the "nth failure" that
    // destroyed the session.
    await authenticationPage.verificationCodeInput.fill(BAD_CODE);
    await authenticationPage.continueButton.click();
    await expect(page.getByText(invalidVerificationMessage)).toBeVisible();
    await expect(page.getByText(tooManyVerificationAttemptsMessage)).toBeHidden();
  });

  test('Keeps the reset token usable after repeated bad password-reset submissions', async ({
    page,
    authenticationPage,
    playwrightPage,
  }) => {
    const { email } = await authenticationPage.signUpAndVerifyEmail();
    await playwrightPage.logout();

    await authenticationPage.goToPasswordReset();
    await authenticationPage.fillOutResetPasswordForm(email);
    // Wait for the confirmation message so the POST that creates the reset-token row has
    // completed before we query the DB — otherwise the read races the request.
    await expect(
      page.getByText('You will receive an email with instructions if an account exists and is eligible for password reset.'),
    ).toBeVisible();

    // A reset token row should exist in the DB at this point.
    const issuedToken = await getPasswordResetToken(email);
    expect(issuedToken).toBeTruthy();

    const password = authenticationPage.generateTestPassword();

    // The reset endpoint is unauthenticated, so a bad submission must never consume or delete the token: anyone who
    // knows an email address could otherwise destroy that account's pending reset. Guessing is not viable either
    // (random UUID, IP rate limited). Each submission reloads the verify page with the bad code, then the page
    // redirects back with an `error=` query param.
    for (let attempt = 1; attempt <= MAX_VERIFICATION_ATTEMPTS; attempt++) {
      await authenticationPage.goToPasswordResetVerify({ email, code: BAD_RESET_TOKEN });
      await authenticationPage.fillOutResetPasswordVerifyForm(password, password);
      await page.waitForURL(/\/auth\/(password-reset\/verify|login).*[?&]error=/);
      expect(await hasPasswordResetToken(email, issuedToken!.token)).toBe(true);
    }

    // The real token still works, and using it consumes it
    await authenticationPage.goToPasswordResetVerify({ email, code: issuedToken!.token });
    await authenticationPage.fillOutResetPasswordVerifyForm(password, password);
    await expect.poll(() => hasPasswordResetToken(email, issuedToken!.token)).toBe(false);
    await expect(page.getByText(invalidResetTokenMessage)).toBeHidden();
  });

  test('Locks the account after MAX failed logins and then refuses the correct password', async ({
    page,
    authenticationPage,
    playwrightPage,
  }) => {
    const { email, password } = await authenticationPage.signUpAndVerifyEmail();
    await playwrightPage.logout();

    for (let attempt = 1; attempt <= MAX_FAILED_LOGIN_ATTEMPTS; attempt++) {
      await authenticationPage.fillOutLoginForm(email, `${password}-wrong`);
      await page.waitForURL(/\/auth\/login.*[?&]error=/);
      const { failedLoginAttempts, lockedUntil } = await getUserLockoutState(email);
      expect(failedLoginAttempts).toBe(attempt);
      // The lock is written by the same statement as the attempt that reaches the limit, and not before
      expect(lockedUntil !== null).toBe(attempt === MAX_FAILED_LOGIN_ATTEMPTS);
    }

    const { lockedUntil } = await getUserLockoutState(email);
    const minutesUntilUnlock = ((lockedUntil as Date).getTime() - Date.now()) / 60_000;
    expect(minutesUntilUnlock).toBeGreaterThan(ACCOUNT_LOCKOUT_DURATION_MINUTES - 2);
    expect(minutesUntilUnlock).toBeLessThanOrEqual(ACCOUNT_LOCKOUT_DURATION_MINUTES);

    // The right password does not get past the lock, and does not clear it
    await authenticationPage.fillOutLoginForm(email, password);
    await page.waitForURL(/\/auth\/login.*[?&]error=/);
    expect(page.url()).not.toContain('/app');
    expect(await getUserLockoutState(email)).toMatchObject({ failedLoginAttempts: MAX_FAILED_LOGIN_ATTEMPTS, lockedUntil });
  });
});
