import { decodeBase32IgnorePadding, generateTOTP } from '@jetstream/auth/server';
import { PasswordSchema } from '@jetstream/types';
import { expect, Locator, Page } from '@playwright/test';
import { randomBytes } from 'crypto';
import {
  getPasswordResetToken,
  getUserSessionByEmail,
  getUserSessionsByEmail,
  hasPasswordResetToken,
  verifyEmailLogEntryExists,
} from '../e2e-database-validation.utils';

const TOTP_INTERVAL_SEC = 30;
const TOTP_INTERVAL_MS = TOTP_INTERVAL_SEC * 1000;

/**
 * Most recent TOTP window submitted per secret. Keyed by secret rather than stored on the page object because
 * specs create more than one AuthenticationPage for the same user, and enrollment and sign-in both consume codes.
 */
const lastTotpWindowConsumedBySecret = new Map<string, number>();

export class AuthenticationPage {
  readonly page: Page;

  readonly routes = {
    signup: (wildcard = false) => `/auth/signup/${wildcard ? '*' : ''}`,
    login: (wildcard = false) => `/auth/login/${wildcard ? '*' : ''}`,
    passwordReset: (wildcard = false) => `/auth/password-reset/${wildcard ? '*' : ''}`,
    passwordResetVerify: (wildcard = false) => `/auth/password-reset/verify/${wildcard ? '*' : ''}`,
    mfaVerify: (wildcard = false) => `/auth/verify/${wildcard ? '*' : ''}`,
  } as const;

  readonly signInFromHomePageButton: Locator;
  readonly signUpFromHomePageButton: Locator;
  readonly signUpCtaFromHomePageButton: Locator;

  readonly signInFromFormLink: Locator;
  readonly signUpFromFormLink: Locator;
  readonly loginPageFromPasswordReset: Locator;

  readonly signInButton: Locator;
  readonly signUpButton: Locator;
  readonly submitButton: Locator;
  readonly continueButton: Locator;

  readonly showHidePasswordButton: Locator;
  readonly forgotPasswordLink: Locator;

  readonly googleAuthButton: Locator;
  readonly salesforceAuthButton: Locator;

  readonly emailInput: Locator;
  readonly passwordInput: Locator;
  readonly confirmPasswordInput: Locator;
  readonly newPasswordInput: Locator;
  readonly fullNameInput: Locator;
  readonly verificationCodeInput: Locator;
  readonly rememberDeviceInput: Locator;

  readonly mfaTotpMenuButton: Locator;
  readonly mfaEmailMenuButton: Locator;

  /** Identity prompt that guards 2FA, password and account changes made from the profile page */
  readonly stepUpModal: Locator;
  readonly stepUpPasswordInput: Locator;
  readonly stepUpVerifyButton: Locator;

  /** Checkbox on the sign-up form */
  readonly tosCheckbox: Locator;
  /** Checkbox on the /auth/accept-terms gate page */
  readonly acceptTermsCheckbox: Locator;
  /** Submit button on the /auth/accept-terms gate page */
  readonly acceptTermsButton: Locator;

  constructor(page: Page) {
    this.page = page;
    this.signInFromHomePageButton = page.getByRole('link', { name: 'Log in', exact: true });
    this.signUpFromHomePageButton = page.getByRole('link', { name: 'Sign up', exact: true });
    this.signUpCtaFromHomePageButton = page.getByRole('link', { name: 'Get started for free' }).first();

    this.signUpFromFormLink = page.getByText('Need to register? Sign up').getByRole('link', { name: 'Sign up', exact: true });
    this.signInFromFormLink = page.getByText('Already have an account? Login').getByRole('link', { name: 'Login', exact: true });
    this.loginPageFromPasswordReset = page.getByRole('link', { name: 'Go to Login Page' });

    this.signInButton = page.getByRole('button', { name: 'Sign in', exact: true });
    this.signUpButton = page.getByRole('button', { name: 'Sign up', exact: true });
    // Exact so it never resolves to the "Continue with SSO" button that sits next to it on the login form
    this.continueButton = page.getByRole('button', { name: 'Continue', exact: true });
    this.submitButton = page.getByRole('button', { name: 'Submit' });

    this.showHidePasswordButton = page.getByRole('button', { name: /(Show|Hide) Password/ });
    this.forgotPasswordLink = page.getByRole('link', { name: 'Forgot password?' });
    this.googleAuthButton = page.getByRole('button', { name: 'Google Logo Google' });
    this.salesforceAuthButton = page.getByRole('button', { name: 'Salesforce Logo Salesforce' });

    this.emailInput = page.getByLabel('Email Address');
    this.fullNameInput = page.getByLabel('Full Name');
    this.passwordInput = page.getByLabel('Password', { exact: true });
    this.newPasswordInput = page.getByLabel('New Password');
    this.confirmPasswordInput = page.getByLabel('Confirm Password');
    this.verificationCodeInput = page.getByLabel('Verification Code');
    this.rememberDeviceInput = page.getByLabel('Remember this device');

    this.mfaTotpMenuButton = page.getByTestId('mfa-totp-menu-button');
    this.mfaEmailMenuButton = page.getByTestId('mfa-email-menu-button');

    this.stepUpModal = page.getByTestId('step-up-auth-modal');
    this.stepUpPasswordInput = page.locator('#step-up-password');
    this.stepUpVerifyButton = page.getByRole('button', { name: 'Verify' });

    this.tosCheckbox = page.getByLabel('I agree to the Terms of Service, Privacy Policy, and Data Processing Agreement');
    this.acceptTermsCheckbox = page.getByLabel(
      'I have read and agree to the Terms of Service, Privacy Policy, and Data Processing Agreement',
    );
    this.acceptTermsButton = page.getByRole('button', { name: 'Accept and Continue' });
  }

  /** Accepts TOS on the /auth/accept-terms gate page and waits for redirect to /app */
  async acceptTosGatePage() {
    await this.acceptTermsCheckbox.check();
    await this.acceptTermsButton.click();
    await this.page.waitForURL(`**/app/**`);
  }

  async goToSignUp(viaHomePage = true) {
    if (viaHomePage) {
      await this.page.goto('/');
      await this.signUpFromHomePageButton.click();
    } else {
      await this.page.goto(this.routes.signup());
    }
  }

  async goToLogin(viaHomePage = true) {
    if (viaHomePage) {
      await this.page.goto('/');
      await this.signInFromHomePageButton.click();
    } else {
      await this.page.goto(this.routes.login());
    }
  }

  async goToPasswordReset() {
    await this.page.goto(this.routes.passwordReset());
  }

  async goToPasswordResetVerify(params?: { email: string; code: string }) {
    await this.page.goto(`${this.routes.passwordResetVerify()}?${new URLSearchParams(params).toString()}`);
  }

  async goToMfaVerify() {
    await this.page.goto(this.routes.mfaVerify());
  }

  generateTestEmail(domain = 'playwright.getjetstream.app') {
    return `test-${new Date().getTime()}.${randomBytes(8).toString('hex')}@${domain}`;
  }

  generateTestName() {
    return `Test User ${new Date().getTime()}${randomBytes(8).toString('hex')}`;
  }

  /**
   * Random-only on purpose. This used to embed `Date.now()` and loop until `PasswordSchema` accepted the
   * result, but the schema rejects 4+ repeated characters and there are multi-hour stretches where every
   * epoch-millisecond timestamp contains one (2026-09-08 15:06–17:53 UTC: every timestamp began `17888 8`).
   * The loop then spun synchronously, which also starved Playwright's test timeout, and froze the worker
   * until the clock moved on. Bounded so a future schema change can never turn this back into a hang.
   */
  generateTestPassword() {
    for (let attempt = 0; attempt < 100; attempt++) {
      const password = `PWD-${randomBytes(12).toString('hex')}!`;
      if (PasswordSchema.safeParse(password).success) {
        return password;
      }
    }
    throw new Error('Unable to generate a password that satisfies PasswordSchema');
  }

  async signUpWithoutEmailVerification(emailOverride?: string, initialLoginPage?: string) {
    const email = emailOverride || this.generateTestEmail();
    const name = this.generateTestName();
    const password = this.generateTestPassword();

    await this.fillOutSignUpForm(email, name, password, password, initialLoginPage);

    await expect(this.page.getByText('Verify your email address')).toBeVisible();

    // ensure email verification was sent
    await verifyEmailLogEntryExists(email, 'Verify your email');

    return {
      email,
      name,
      password,
    };
  }

  async signUpAndVerifyEmail(emailOverride?: string, initialLoginPage?: string) {
    const { email, name, password } = await this.signUpWithoutEmailVerification(emailOverride, initialLoginPage);

    // ensure email verification was sent
    await verifyEmailLogEntryExists(email, 'Verify your email');

    // Get token from session
    const sessions = await getUserSessionsByEmail(email);
    const pendingVerification = sessions.find((session) => session.pendingVerification?.length)?.pendingVerification || [];

    await expect(pendingVerification).toHaveLength(1);

    if (pendingVerification[0].type !== 'email') {
      throw new Error('Expected email verification');
    }
    const { token } = pendingVerification[0];

    await this.verificationCodeInput.fill(token);
    await this.continueButton.click();

    // After email verification, the user may be redirected to the TOS acceptance gate
    // before reaching the app — handle both cases.
    await this.page.waitForURL(/\/(app\/|auth\/accept-terms)/);
    if (this.page.url().includes('/auth/accept-terms')) {
      await this.acceptTosGatePage();
    }

    await verifyEmailLogEntryExists(email, 'Welcome to Jetstream');

    return {
      email,
      name,
      password,
    };
  }

  async signUpAndVerifyEmailPauseBeforeEnrollInOtp(emailOverride?: string, initialLoginPage?: string) {
    const { email, name, password } = await this.signUpWithoutEmailVerification(emailOverride, initialLoginPage);

    // ensure email verification was sent
    await verifyEmailLogEntryExists(email, 'Verify your email');

    // Get token from session
    const sessions = await getUserSessionsByEmail(email);
    const pendingVerification = sessions.find((session) => session.pendingVerification?.length)?.pendingVerification || [];

    await expect(pendingVerification).toHaveLength(1);

    if (pendingVerification[0].type !== 'email') {
      throw new Error('Expected email verification');
    }
    const { token } = pendingVerification[0];

    await this.verificationCodeInput.fill(token);
    await this.continueButton.click();

    // user should be prompted to enroll in TOTP
    await expect(this.page.getByRole('heading', { name: 'Scan the QR code with your' })).toBeVisible();

    return {
      email,
      name,
      password,
    };
  }

  /**
   * 2FA, password and account changes are answered with the identity prompt first; the account's
   * password satisfies it. One verification covers further changes from the same tab for a few
   * minutes, so only the first change after a page load or login prompts. Turning on email 2FA never
   * prompts.
   */
  async completeStepUpWithPassword(password: string) {
    await this.stepUpModal.waitFor();
    await this.stepUpPasswordInput.fill(password);
    await this.stepUpVerifyButton.click();
    await this.stepUpModal.waitFor({ state: 'hidden' });
  }

  async enrollInOtpForLoggedInUser(password: string) {
    // go to profile page
    await this.page.getByRole('button', { name: 'Avatar' }).click();
    await this.page.getByRole('menuitem', { name: 'Profile' }).click();
    // Setup TOTP MFA - identity is verified when enrollment starts, before the secret is shown
    await this.page.getByRole('button', { name: 'Set Up' }).click();
    await this.completeStepUpWithPassword(password);
    const secret = await this.page.getByTestId('totp-secret').innerText();
    // save a valid token
    await this.page.getByTestId('settings-page').getByRole('textbox').click();
    const code = await this.generateUnusedTotpCode(secret);
    await this.page.getByTestId('settings-page').getByRole('textbox').fill(code);
    await this.page.getByRole('button', { name: 'Save' }).click();
    await expect(this.page.getByRole('heading', { name: 'Authenticator App Active' }).getByText('Active', { exact: true })).toBeVisible();

    return secret;
  }

  async enrollInOtp(email: string) {
    await expect(this.page.getByRole('heading', { name: 'Scan the QR code with your' })).toBeVisible();
    const { pendingMfaEnrollment } = await getUserSessionByEmail(email);
    expect(pendingMfaEnrollment?.factor).toBeTruthy();

    const secret = (await this.page.getByTestId('totp-secret').textContent()) || '';
    const code = await this.generateUnusedTotpCode(secret);

    await this.verificationCodeInput.fill(code);
    await this.continueButton.click();

    await this.page.waitForURL(`**/app/**`);

    return { secret };
  }

  async signUpAndVerifyEmailAndEnrollInOtp(emailOverride?: string, initialLoginPage?: string) {
    const { email, name, password } = await this.signUpAndVerifyEmailPauseBeforeEnrollInOtp(emailOverride, initialLoginPage);

    const { secret } = await this.enrollInOtp(email);

    await verifyEmailLogEntryExists(email, 'Welcome to Jetstream');

    return {
      email,
      name,
      password,
      secret,
    };
  }

  async loginAndVerifyEmail(email: string, password: string, rememberMe = false, waitForPage = '**/app/**') {
    await this.fillOutLoginForm(email, password);

    await expect(this.page.getByText('Enter verification code')).toBeVisible();
    await expect(this.page.getByText(email)).toBeVisible();

    // ensure email verification was sent
    await verifyEmailLogEntryExists(email, 'Verify your identity');

    await this.verifyEmail(email, rememberMe, waitForPage);
  }

  /**
   * Signs in a member whose team requires an authenticator app and who has not enrolled one yet. The team does not
   * allow email as an MFA method, so the server offers no second factor and goes straight to enrollment.
   */
  async loginAndExpectOtpEnrollment(email: string, password: string) {
    await this.fillOutLoginForm(email, password);

    await this.page.waitForURL('**/auth/mfa-enroll/');
    await expect(this.page.getByRole('heading', { name: 'Scan the QR code with your' })).toBeVisible();
  }

  async loginAndVerifyTotp(email: string, password: string, secret: string, rememberMe = false) {
    await this.fillOutLoginForm(email, password);

    await expect(this.page.getByText('Enter your verification code from your authenticator app')).toBeVisible();

    await this.verifyTotp(email, secret, rememberMe);
  }

  async verifyEmail(email: string, rememberMe = false, waitForPage = '**/app/**') {
    // Get token from session
    const sessions = await getUserSessionsByEmail(email);
    const pendingVerification = sessions.find((session) => session.pendingVerification?.length)?.pendingVerification || [];

    await expect(pendingVerification).toHaveLength(1);

    if (pendingVerification.some(({ type }) => type !== '2fa-email' && type !== 'email')) {
      throw new Error('Expected email verification');
    }

    const { token } = pendingVerification[0] as { token: string };

    await this.verificationCodeInput.fill(token);
    if (rememberMe) {
      await this.rememberDeviceInput.check();
    }
    await this.continueButton.click();

    await this.page.waitForURL(waitForPage);
  }

  /**
   * The server burns every TOTP code it accepts (enrollment, sign-in and step-up), so two uses inside the same
   * 30s window would submit the identical code and the second would be rejected as a replay. This waits for the
   * next window when the current one was already used for this secret, then returns a never-submitted code.
   */
  async generateUnusedTotpCode(secret: string) {
    let currentWindow = Math.floor(Date.now() / TOTP_INTERVAL_MS);
    const lastWindowConsumed = lastTotpWindowConsumedBySecret.get(secret);
    if (lastWindowConsumed !== undefined && currentWindow <= lastWindowConsumed) {
      const nextWindowStartMs = (lastWindowConsumed + 1) * TOTP_INTERVAL_MS;
      await this.page.waitForTimeout(Math.max(0, nextWindowStartMs - Date.now() + 1000));
      currentWindow = Math.floor(Date.now() / TOTP_INTERVAL_MS);
    }

    // generateTOTP reads the clock again on its own, so if we're within ~1s of the window boundary the
    // generated code could land in the next window while we recorded this one. Wait out the remainder
    // to keep the recorded window and the code's actual window in sync.
    const msRemainingInWindow = TOTP_INTERVAL_MS - (Date.now() % TOTP_INTERVAL_MS);
    if (msRemainingInWindow < 1000) {
      await this.page.waitForTimeout(msRemainingInWindow + 1000);
      currentWindow = Math.floor(Date.now() / TOTP_INTERVAL_MS);
    }
    lastTotpWindowConsumedBySecret.set(secret, currentWindow);

    return generateTOTP(decodeBase32IgnorePadding(secret), TOTP_INTERVAL_SEC, 6);
  }

  async verifyTotp(email: string, secret: string, rememberMe = false) {
    const code = await this.generateUnusedTotpCode(secret);

    // Get token from session
    const sessions = await getUserSessionsByEmail(email);
    const pendingVerification = sessions.find((session) => session.pendingVerification?.length)?.pendingVerification || [];
    const pendingVerificationLength = pendingVerification.length;

    await expect(pendingVerificationLength).toBeGreaterThanOrEqual(1);

    if (pendingVerification[0].type !== '2fa-otp') {
      throw new Error('Expected totp verification as primary');
    }

    await this.verificationCodeInput.fill(code);

    if (rememberMe) {
      await this.rememberDeviceInput.check();
    } else {
      await this.rememberDeviceInput.uncheck();
    }

    await this.continueButton.click();

    await this.page.waitForURL(`**/app/**`);
  }

  async resetPassword(email: string) {
    const password = this.generateTestPassword();

    await this.goToPasswordReset();
    await this.fillOutResetPasswordForm(email);
    await expect(
      this.page.getByText('You will receive an email with instructions if an account exists and is eligible for password reset.'),
    ).toBeVisible();

    // ensure email verification was sent
    await verifyEmailLogEntryExists(email, 'Reset your password');
    const { token: code } = await getPasswordResetToken(email);

    await this.goToPasswordResetVerify({ email, code });

    await this.fillOutResetPasswordVerifyForm(password, password);

    const passwordResetToken = await hasPasswordResetToken(email, code);
    await expect(passwordResetToken).toBeFalsy();

    await this.fillOutLoginForm(email, password);
    // TODO: what about 2fa?

    await this.page.waitForURL(`**/app/**`);
  }

  async fillOutLoginForm(email: string, password: string) {
    await this.goToLogin();

    await expect(this.signUpFromFormLink).toBeVisible();
    await expect(this.googleAuthButton).toBeVisible();
    await expect(this.salesforceAuthButton).toBeVisible();

    await this.emailInput.click();
    await this.emailInput.fill(email);

    // Continue triggers SSO discovery; password field and form controls appear after
    await this.continueButton.click();

    await expect(this.forgotPasswordLink).toBeVisible();
    await expect(this.signInButton).toBeVisible();
    await expect(this.passwordInput).toBeVisible();

    await this.passwordInput.click();
    await this.passwordInput.fill(password);

    await this.signInButton.click();
  }

  /**
   * Fills in the email and clicks Continue without expecting the password step to appear.
   * Use this for testing email validation, where an invalid email prevents the form from advancing.
   */
  async submitLoginEmailStep(email: string) {
    await this.goToLogin();

    await expect(this.signUpFromFormLink).toBeVisible();
    await expect(this.googleAuthButton).toBeVisible();
    await expect(this.salesforceAuthButton).toBeVisible();

    await this.emailInput.click();
    await this.emailInput.fill(email);
    await this.continueButton.click();
  }

  /**
   * Fills in the email on the sign-up form and clicks Continue without expecting the
   * registration fields to appear. Use this for testing email validation where an invalid
   * email prevents the form from advancing.
   */
  async submitSignUpEmailStep(email: string) {
    await this.goToSignUp();

    await this.page.goto('/');
    await this.signUpFromHomePageButton.click();

    await expect(this.signInFromFormLink).toBeVisible();
    await expect(this.googleAuthButton).toBeVisible();
    await expect(this.salesforceAuthButton).toBeVisible();

    await this.emailInput.click();
    await this.emailInput.fill(email);
    await this.continueButton.click();
  }

  async fillOutSignUpForm(email: string, name: string, password: string, confirmPassword: string, initialLoginPage?: string) {
    await this.goToSignUp();

    await this.page.goto(initialLoginPage || '/');
    await this.signUpFromHomePageButton.click();

    await expect(this.signInFromFormLink).toBeVisible();
    await expect(this.googleAuthButton).toBeVisible();
    await expect(this.salesforceAuthButton).toBeVisible();

    await this.emailInput.click();
    await this.emailInput.fill(email);

    // Continue triggers SSO discovery; registration fields appear after
    await this.continueButton.click();

    await expect(this.signUpButton).toBeVisible();

    await this.fullNameInput.click();
    await this.fullNameInput.fill(name);

    await this.passwordInput.click();
    await this.passwordInput.fill(password);

    await this.confirmPasswordInput.click();
    await this.confirmPasswordInput.fill(confirmPassword);

    await this.tosCheckbox.check();

    await this.signUpButton.click();
  }

  async fillOutVerification(email: string, name: string, password: string, confirmPassword: string) {
    await this.passwordInput.click();
    await this.passwordInput.fill(password);

    await this.signUpButton.click();
  }

  async fillOutResetPasswordForm(email: string) {
    await this.page.goto('/');
    await this.signInFromHomePageButton.click();

    // Fill email and click Continue to trigger SSO discovery, which reveals the forgot password link
    await this.emailInput.fill(email);
    await this.continueButton.click();

    await this.forgotPasswordLink.click();

    await expect(this.loginPageFromPasswordReset).toBeVisible();
    await expect(this.submitButton).toBeVisible();

    await this.emailInput.click();
    await this.emailInput.fill(email);

    await this.submitButton.click();
  }

  async fillOutResetPasswordVerifyForm(password: string, confirmPassword: string) {
    await this.newPasswordInput.click();
    await this.newPasswordInput.fill(password);

    await this.confirmPasswordInput.click();
    await this.confirmPasswordInput.fill(confirmPassword);

    await this.submitButton.click();
  }

  async loginOrGoToAppIfLoggedIn(email: string, password: string) {
    const alreadyLoggedInBtn = this.page.getByRole('link', { name: 'Go to Jetstream' });

    if (await alreadyLoggedInBtn.isVisible()) {
      await alreadyLoggedInBtn.click();
    } else {
      await this.fillOutLoginForm(email, password);
    }
  }
}
