import { logger, prisma } from '@jetstream/api-config';
import { Maybe } from '@jetstream/types';
import type { Request, Response } from 'express';
import { PLACEHOLDER_USER_ID } from './auth.constants';
import { AuthError } from './auth.errors';
import { getApiAddressFromReq } from './auth.utils';
import { getLoggableError } from './loggable-error.util';

export type Action =
  | 'LOGIN'
  | 'PASSWORD_SET'
  | 'PASSWORD_REMOVE'
  | 'PASSWORD_RESET_REQUEST'
  | 'PASSWORD_RESET_COMPLETION'
  | 'OAUTH_INIT'
  | 'LINK_IDENTITY_INIT'
  | 'LINK_IDENTITY'
  | 'UNLINK_IDENTITY'
  | 'EMAIL_VERIFICATION'
  | '2FA_VERIFICATION'
  | '2FA_RESEND_VERIFICATION'
  | '2FA_SETUP'
  | '2FA_REMOVAL'
  | '2FA_ACTIVATE'
  | '2FA_DEACTIVATE'
  | 'REVOKE_SESSION'
  | 'DELETE_ACCOUNT'
  | 'DESKTOP_LOGIN_TOKEN_ISSUED'
  | 'DESKTOP_LOGIN_TOKEN_REUSED'
  | 'WEB_EXTENSION_LOGIN_TOKEN_ISSUED'
  | 'WEB_EXTENSION_LOGIN_TOKEN_REUSED'
  | 'SSO_LOGIN'
  | 'SSO_DISCOVER'
  | 'SSO_START'
  | 'SSO_JIT_PROVISIONED'
  | 'CAPTCHA_FAILED'
  | 'TOS_ACCEPTED'
  | 'STEP_UP_AUTH'
  | 'EMAIL_CHANGE_REQUEST'
  | 'EMAIL_CHANGE_COMPLETED'
  | 'EMAIL_CHANGE_CANCELLED'
  | 'EMAIL_CHANGE_FAILED';

export const actionDisplayName: Record<Action, string> = {
  LOGIN: 'Login Attempt',
  PASSWORD_SET: 'Password Set',
  PASSWORD_REMOVE: 'Password Removed',
  PASSWORD_RESET_REQUEST: 'Password Reset Request',
  PASSWORD_RESET_COMPLETION: 'Password Reset Completion',
  OAUTH_INIT: 'OAuth Login Initialization',
  LINK_IDENTITY_INIT: 'Link Identity Initialization',
  LINK_IDENTITY: 'Link Identity Completion',
  UNLINK_IDENTITY: 'Unlink Identity',
  EMAIL_VERIFICATION: 'Email Verification',
  '2FA_VERIFICATION': '2FA Verification',
  '2FA_RESEND_VERIFICATION': '2FA Resend Verification',
  '2FA_SETUP': '2FA Setup',
  '2FA_REMOVAL': '2FA Removal',
  '2FA_ACTIVATE': '2FA Activate',
  '2FA_DEACTIVATE': '2FA Deactivate',
  REVOKE_SESSION: 'Revoke Session',
  DELETE_ACCOUNT: 'Delete Account',
  DESKTOP_LOGIN_TOKEN_ISSUED: 'Desktop Login Token Issued',
  DESKTOP_LOGIN_TOKEN_REUSED: 'Desktop Login Token Reused',
  WEB_EXTENSION_LOGIN_TOKEN_ISSUED: 'Web Extension Login Token Issued',
  WEB_EXTENSION_LOGIN_TOKEN_REUSED: 'Web Extension Login Token Reused',
  SSO_LOGIN: 'SSO Login',
  SSO_DISCOVER: 'SSO Discovery Attempt',
  SSO_START: 'SSO Login Start',
  SSO_JIT_PROVISIONED: 'SSO JIT User Provisioned',
  CAPTCHA_FAILED: 'Captcha Verification Failed',
  TOS_ACCEPTED: 'Terms of Service Accepted',
  STEP_UP_AUTH: 'Re-authentication',
  EMAIL_CHANGE_REQUEST: 'Email Change Requested',
  EMAIL_CHANGE_COMPLETED: 'Email Change Completed',
  EMAIL_CHANGE_CANCELLED: 'Email Change Cancelled',
  EMAIL_CHANGE_FAILED: 'Email Change Failed',
};

export const methodDisplayName: Record<string, string> = {
  CREDENTIALS: 'Username/Password',
  GOOGLE: 'Google',
  SALESFORCE: 'Salesforce',
  SAML: 'SAML SSO',
  OIDC: 'OIDC SSO',
  USER_PROFILE: 'User Profile',
  EMAIL_LINK: 'Email Link',
  // Step-up factors, recorded as the uppercased StepUpMethod.
  PASSWORD: 'Password',
  '2FA-OTP': 'Authenticator App',
  EMAIL: 'Emailed Code',
};

interface LoginActivity {
  action: Action;
  method?: Maybe<string>;
  success: boolean;
  email?: Maybe<string>;
  userId?: Maybe<string>;
  teamId?: Maybe<string>;
  ipAddress?: Maybe<string>;
  userAgent?: Maybe<string>;
  errorMessage?: Maybe<string>;
  requestId?: Maybe<string>;
}

export async function createUserActivityFromReq(
  req: Request<unknown, unknown, unknown, unknown>,
  res: Response<unknown>,
  data: LoginActivity,
) {
  try {
    const ipAddress = getApiAddressFromReq(req);
    const userAgent = req.get('user-agent');
    const resolvedUserId = data.userId || req.session?.user?.id;
    // Placeholder sessions (e.g., registering with an already-in-use email) have no real User row,
    // so the FK on LoginActivity.userId would reject the insert. Drop the id but keep the audit row.
    const userId = resolvedUserId === PLACEHOLDER_USER_ID ? null : resolvedUserId;
    const email = data.email || req.session?.user?.email;
    const requestId = data.requestId || res.locals?.['requestId'];

    createUserActivity({ ...data, userId, email, ipAddress, userAgent, requestId }).catch((ex) =>
      logger.error({ ...getLoggableError(ex) }, 'Error creating login activity'),
    );
  } catch (ex) {
    logger.error({ ...getLoggableError(ex) }, 'Error creating login activity');
  }
}

export async function createUserActivityFromReqWithError(
  req: Request<unknown, unknown, unknown, unknown>,
  res: Response<unknown>,
  ex: unknown,
  data: LoginActivity,
) {
  try {
    data.success = false;
    if (ex instanceof AuthError) {
      data.errorMessage = `${ex.type}: ${ex.message}`;
      data.userId = data.userId || ex.userId;
    } else if (ex instanceof Error) {
      // Database errors can quote row values in their message, and this is stored and shown to users
      data.errorMessage = getLoggableError(ex).message;
    }
    createUserActivityFromReq(req, res, data);
  } catch (ex) {
    logger.error({ ...getLoggableError(ex) }, 'Error creating login activity');
  }
}

export async function createUserActivity(data: LoginActivity) {
  try {
    data.success = data.success ?? false;
    prisma.orm.public.LoginActivity.select('id')
      .create(data)
      .catch((ex) => logger.error({ ...getLoggableError(ex) }, 'Error creating login activity'));
  } catch (ex) {
    logger.error({ ...getLoggableError(ex) }, 'Error creating login activity');
  }
}
