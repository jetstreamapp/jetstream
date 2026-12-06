export const CURRENT_TOS_VERSION = '2026-03-19';

// Used as a stand-in user for pre-auth flows that should not reveal whether an account exists
// (e.g., registering with an already-in-use email). Never references a real User row, so any
// code writing rows that FK to User must treat this id as "no user" and store null instead.
export const PLACEHOLDER_USER_ID = '00000000-0000-0000-0000-000000000000';

export const PASSWORD_RESET_DURATION_MINUTES = 30;
export const TOKEN_DURATION_MINUTES = 15;
export const EMAIL_VERIFICATION_TOKEN_DURATION_HOURS = 1;
// Minimum time between "you already have an account" emails to one address. Anyone can trigger one by
// signing up with someone else's email address, so this caps how often the sign up form reaches that inbox.
export const EXISTING_ACCOUNT_NOTICE_INTERVAL_HOURS = 1;

// Maximum failed OTP / reset-token submissions before we invalidate the attempt
// (destroy the session for /auth/verify, delete the reset row for /password/reset/verify).
export const MAX_VERIFICATION_ATTEMPTS = 5;

// Per-account ceiling on second-factor submissions at /auth/verify, counted across every session and
// IP address so that completing the first factor again does not hand out a fresh budget. Sized at two
// sessions' worth of MAX_VERIFICATION_ATTEMPTS so a user who mistypes a few codes is never caught by it,
// while an account-wide guessing campaign is capped at this many codes per window.
export const MAX_SECOND_FACTOR_ATTEMPTS_PER_ACCOUNT = 10;
export const SECOND_FACTOR_ATTEMPT_WINDOW_MINUTES = 15;

// How long a minted-but-unconfirmed TOTP secret stays on the session. Long enough to install an
// authenticator app and scan the code, short enough that an abandoned enrollment does not leave a
// usable secret sitting on the session until it expires.
export const TOTP_ENROLLMENT_TTL_MINUTES = 15;

// How long a step-up grant remains usable. It covers every protected action until then, so this is
// how long one verification lasts: long enough to set up an authenticator and adjust the other
// factors in one sitting, short enough that an unattended tab does not stay verified for long.
export const STEP_UP_AUTH_TTL_MINUTES = 10;
// How long a started account link may take to come back from the provider. Matches the step-up grant
// it was started under, so the provider round trip cannot outlive the verification behind it.
export const IDENTITY_LINK_INTENT_TTL_MINUTES = 10;
// Cool-down after exhausting MAX_VERIFICATION_ATTEMPTS step-up submissions. Unlike /auth/verify we
// do NOT destroy the session here - the user is already authenticated and killing a working session
// over a few mistyped passwords is a self-inflicted denial of service.
export const STEP_UP_LOCKOUT_MINUTES = 15;

// Lifetime of the token emailed to the new address to prove mailbox ownership.
export const EMAIL_CHANGE_TOKEN_DURATION_MINUTES = 60;
// Minimum time between completed email changes for a single user.
export const EMAIL_CHANGE_MIN_INTERVAL_HOURS = 24;
// Blocks the compromised-mailbox -> password reset -> change email -> permanent takeover chain by
// forcing an attacker who reset the password to wait, giving the real owner time to notice.
export const PASSWORD_RESET_EMAIL_CHANGE_COOLDOWN_HOURS = 24;

export const DELETE_AUTH_ACTIVITY_DAYS = 365;
export const DELETE_EMAIL_ACTIVITY_DAYS = 180;
export const DELETE_TOKEN_DAYS = 3;
export const DELETE_MAILGUN_WEBHOOK_DAYS = 30;
export const DELETE_EXPIRED_DOMAIN_VERIFICATION_DAYS = 1;
