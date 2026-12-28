import { ENV, getLogger } from '@jetstream/api-config';
import {
  AuthError,
  beginTotpEnrollment,
  checkMfaActionAllowedOrThrow,
  consumeTotpEnrollmentOnceOrThrow,
  createOrUpdateOtpAuthFactor,
  createUserActivityFromReq,
  createUserActivityFromReqWithError,
  deleteAuthFactor,
  generatePasswordResetToken,
  getAllSessions,
  getLoginConfiguration,
  InvalidVerificationToken,
  isPasswordLoginAllowedForUser,
  notifySessionsRevoked,
  PASSWORD_RESET_DURATION_MINUTES,
  removeIdentityFromUser,
  removePasswordFromUser,
  revokeAllUserSessions,
  revokeExternalSession,
  revokeUserSession,
  setPasswordForUser,
  toggleEnableDisableAuthFactor,
} from '@jetstream/auth/server';
import { getDefaultLoginConfigurationUI, LoginConfigurationUI, OauthProviderTypeSchema, StepUpNonceSchema } from '@jetstream/auth/types';
import {
  sendAuthenticationChangeConfirmation,
  sendGoodbyeEmail,
  sendInternalAccountDeletionEmail,
  sendPasswordReset,
} from '@jetstream/email';
import { getErrorMessage } from '@jetstream/shared/utils';
import { PasswordSchema, SoqlQueryFormatOptionsSchema, UserProfileUiSchema } from '@jetstream/types';
import { AxiosError } from 'axios';
import { z } from 'zod';
import * as userDbService from '../db/user.db';
import * as stripeService from '../services/stripe.service';
import { AuthenticationError, UserFacingError } from '../utils/error-handler';
import { sendJson } from '../utils/response.handlers';
import { createRoute, RouteValidator } from '../utils/route.utils';

/**
 * Step-up is enforced by the requireStepUpAuth middleware on the route, not here. The nonce is optional so
 * the FIRST attempt - which has no grant yet - passes validation and reaches the step-up check, which
 * answers with the 403 that opens the re-authentication prompt; checkStepUpAuthOrThrow still requires
 * an exact match once a grant exists.
 */

export const routeDefinition = {
  getUserProfile: {
    controllerFn: () => getUserProfile,
    responseType: UserProfileUiSchema,
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
    } satisfies RouteValidator,
  },
  initPassword: {
    controllerFn: () => initPassword,
    responseType: z.any(), // FIXME: need zod type for FullUserFacingProfileSelect
    validators: {
      body: z.object({
        password: PasswordSchema,
        stepUpNonce: StepUpNonceSchema,
      }),
      hasSourceOrg: false,
      logErrorToBugTracker: true,
    } satisfies RouteValidator,
  },
  initResetPassword: {
    controllerFn: () => initResetPassword,
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
    } satisfies RouteValidator,
  },
  deletePassword: {
    controllerFn: () => deletePassword,
    responseType: z.any(), // FIXME: need zod type for FullUserFacingProfileSelect
    validators: {
      body: z.object({ stepUpNonce: StepUpNonceSchema }).optional(),
      hasSourceOrg: false,
      logErrorToBugTracker: true,
    } satisfies RouteValidator,
  },
  getFullUserProfile: {
    controllerFn: () => getFullUserProfile,
    responseType: z.any(), // FIXME: need zod type for FullUserFacingProfileSelect
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
    } satisfies RouteValidator,
  },
  getSessions: {
    controllerFn: () => getSessions,
    responseType: z.any(), // FIXME: need zod type for UserSessionAndExtTokensAndActivityWithLocation
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
    } satisfies RouteValidator,
  },
  revokeSession: {
    controllerFn: () => revokeSession,
    responseType: z.any(), // FIXME: need zod type for UserSessionAndExtTokensAndActivityWithLocation
    validators: {
      params: z.object({
        // Named so the logger and error tracker redact it by key
        sessionId: z.string().min(32).max(64),
      }),
      query: z.object({
        type: z.enum(['SESSION', 'EXTERNAL_SESSION']).optional().default('SESSION'),
      }),
      hasSourceOrg: false,
      logErrorToBugTracker: true,
    } satisfies RouteValidator,
  },
  revokeAllSessions: {
    controllerFn: () => revokeAllSessions,
    responseType: z.any(), // FIXME: need zod type for UserSessionAndExtTokensAndActivityWithLocation
    validators: {
      body: z
        .object({
          exceptId: z.string().min(32).max(64).nullish(),
        })
        .nullish(),
      hasSourceOrg: false,
      logErrorToBugTracker: true,
    } satisfies RouteValidator,
  },
  updateProfile: {
    controllerFn: () => updateProfile,
    responseType: z.any(), // FIXME: need zod type for FullUserFacingProfileSelect
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      body: z.object({
        name: z.string().min(1).max(255).trim().optional(),
        preferences: z
          .object({
            skipFrontdoorLogin: z.boolean().optional(),
            recordSyncEnabled: z.boolean().optional(),
            orgExpirationEmailsEnabled: z.boolean().optional(),
            soqlQueryFormatOptions: SoqlQueryFormatOptionsSchema.optional(),
          })
          .optional(),
      }),
    } satisfies RouteValidator,
  },
  getUserLoginConfiguration: {
    controllerFn: () => getUserLoginConfiguration,
    responseType: z.any(), // FIXME: need zod type
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
    } satisfies RouteValidator,
  },
  beginOtpEnrollment: {
    controllerFn: () => beginOtpEnrollment,
    responseType: z.any(), // FIXME: need zod type
    validators: {
      body: z.object({ stepUpNonce: StepUpNonceSchema }).optional(),
      hasSourceOrg: false,
      logErrorToBugTracker: true,
    } satisfies RouteValidator,
  },
  saveOtpAuthFactor: {
    controllerFn: () => saveOtpAuthFactor,
    responseType: z.any(), // FIXME: need zod type authFactors
    validators: {
      body: z.object({
        code: z.string().min(6).max(6),
      }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  toggleEnableDisableAuthFactor: {
    controllerFn: () => toggleEnableDisableAuthFactorRoute,
    responseType: z.any(), // FIXME: need zod type authFactors
    validators: {
      params: z.object({
        type: z.enum(['2fa-otp', '2fa-email']),
        action: z.enum(['enable', 'disable']),
      }),
      body: z.object({ stepUpNonce: StepUpNonceSchema }).optional(),
      hasSourceOrg: false,
      logErrorToBugTracker: true,
    } satisfies RouteValidator,
  },
  deleteAuthFactor: {
    controllerFn: () => deleteAuthFactorRoute,
    responseType: z.any(), // FIXME: need zod type authFactors
    validators: {
      params: z.object({
        type: z.enum(['2fa-otp', '2fa-email']),
      }),
      body: z.object({ stepUpNonce: StepUpNonceSchema }).optional(),
      hasSourceOrg: false,
      logErrorToBugTracker: true,
    } satisfies RouteValidator,
  },
  unlinkIdentity: {
    controllerFn: () => unlinkIdentity,
    responseType: z.any(), // FIXME: need zod type for FullUserFacingProfileSelect
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      query: z.object({
        provider: OauthProviderTypeSchema,
        providerAccountId: z.string().min(1),
      }),
      body: z.object({ stepUpNonce: StepUpNonceSchema }).optional(),
    } satisfies RouteValidator,
  },
  deleteAccount: {
    controllerFn: () => deleteAccount,
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      body: z.object({
        reason: z.string().nullish(),
        stepUpNonce: StepUpNonceSchema,
      }),
    } satisfies RouteValidator,
  },
};

const getUserProfile = createRoute(routeDefinition.getUserProfile.validators, async ({ user }, req, res, next) => {
  try {
    const userProfile = await userDbService.findIdByUserIdUserFacing({ userId: user.id });
    sendJson(res, userProfile);
  } catch (ex) {
    getLogger().error({ err: ex }, 'Error fetching user profile');
    req.session.destroy(() => {
      next(new AuthenticationError('Unable to get user profile, please log in again'));
    });
  }
});

const getFullUserProfile = createRoute(routeDefinition.getFullUserProfile.validators, async ({ user }, _, res) => {
  sendJson(res, await userDbService.findUserWithIdentitiesById(user.id));
});

/**
 * Tells the user their login methods changed. The change is already saved by the time this is called, so a failed
 * notice is only logged: failing the request would show an error for a change that happened.
 */
async function notifyAuthenticationChanged(
  { id: userId, email }: { id: string; email: string },
  subject: string,
  content: Parameters<typeof sendAuthenticationChangeConfirmation>[2],
) {
  try {
    await sendAuthenticationChangeConfirmation(email, subject, content);
  } catch (ex) {
    getLogger().error({ err: ex, userId, subject }, '[AUTH_CHANGE] Unable to send confirmation email');
  }
}

const initPassword = createRoute(routeDefinition.initPassword.validators, async ({ body, user }, req, res) => {
  const { password } = body;
  const results = await setPasswordForUser(user.id, password, req.session.id);
  if ('error' in results) {
    throw new UserFacingError(results.error);
  }
  await notifyAuthenticationChanged(user, 'A password has been added to your account', {
    heading: 'You have added a password as a login method',
  });

  sendJson(res, await userDbService.findUserWithIdentitiesById(user.id));

  createUserActivityFromReq(req, res, {
    action: 'PASSWORD_SET',
    method: 'USER_PROFILE',
    success: true,
  });
});

const initResetPassword = createRoute(routeDefinition.initResetPassword.validators, async ({ user }, req, res) => {
  const { email, token } = await generatePasswordResetToken(user.email);
  await sendPasswordReset(email, token, PASSWORD_RESET_DURATION_MINUTES);
  sendJson(res);
  createUserActivityFromReq(req, res, {
    action: 'PASSWORD_RESET_REQUEST',
    method: 'USER_PROFILE',
    success: true,
  });
});

const deletePassword = createRoute(routeDefinition.deletePassword.validators, async ({ user }, req, res) => {
  const results = await removePasswordFromUser(user.id);
  if ('error' in results) {
    throw new UserFacingError(results.error.message);
  }

  // Revoke other sessions so an attacker with a stolen session loses access when the legitimate user rotates credentials.
  await revokeAllUserSessions(user.id, req.session.id);

  await notifyAuthenticationChanged(user, 'Your password has been removed from your account', {
    heading: 'You have removed your password as a login method',
  });

  sendJson(res, await userDbService.findUserWithIdentitiesById(user.id));
  createUserActivityFromReq(req, res, {
    action: 'PASSWORD_REMOVE',
    method: 'USER_PROFILE',
    success: true,
  });
});

const updateProfile = createRoute(routeDefinition.updateProfile.validators, async ({ body, user }, _, res) => {
  const userProfile = body;

  try {
    await userDbService.updateUser(user, userProfile);
    sendJson(res, await userDbService.findUserWithIdentitiesById(user.id));
  } catch {
    throw new UserFacingError('There was an error updating the user profile');
  }
});

const getSessions = createRoute(routeDefinition.getSessions.validators, async ({ user }, req, res) => {
  const sessions = await getAllSessions(user.id, req.session.id);
  sendJson(res, sessions);
});

const revokeSession = createRoute(routeDefinition.revokeSession.validators, async ({ params, query, user }, req, res) => {
  const { type } = query;
  if (type === 'SESSION') {
    await revokeUserSession(user.id, params.sessionId);
  } else if (type === 'EXTERNAL_SESSION') {
    await revokeExternalSession(user.id, params.sessionId);
  }
  const sessions = await getAllSessions(user.id, req.session.id);
  sendJson(res, sessions);

  createUserActivityFromReq(req, res, {
    action: 'REVOKE_SESSION',
    method: 'SINGLE',
    success: true,
    userId: user.id,
  });
});

const revokeAllSessions = createRoute(routeDefinition.revokeAllSessions.validators, async ({ body, user }, req, res) => {
  await revokeAllUserSessions(user.id, body?.exceptId);
  const sessions = await getAllSessions(user.id, req.session.id);
  sendJson(res, sessions);

  createUserActivityFromReq(req, res, {
    action: 'REVOKE_SESSION',
    method: 'ALL',
    success: true,
    userId: user.id,
  });
});

const getUserLoginConfiguration = createRoute(routeDefinition.getUserLoginConfiguration.validators, async ({ user }, _, res) => {
  const defaultLoginConfiguration = getDefaultLoginConfigurationUI();

  const activeTeamId = await userDbService.findActiveTeamIdForUser(user.id);
  if (!activeTeamId) {
    sendJson(res, defaultLoginConfiguration);
    return;
  }

  const isPasswordAllowed = await isPasswordLoginAllowedForUser(user.id);
  const loginConfiguration = await getLoginConfiguration({ teamId: activeTeamId }).then((response): LoginConfigurationUI => {
    if (!response) {
      return defaultLoginConfiguration;
    }
    // When SSO is active the identity provider owns the email address - letting a member repoint it
    // would desync the account from the IdP and leave a login path that survives IdP deprovisioning.
    const isSsoManaged = response.ssoEnabled && response.ssoProvider !== 'NONE';
    return {
      isPasswordAllowed,
      isGoogleAllowed: response.allowedProviders.has('google'),
      isSalesforceAllowed: response.allowedProviders.has('salesforce'),
      requireMfa: response.requireMfa,
      allowIdentityLinking: response.allowIdentityLinking,
      allowedMfaMethods: {
        email: response.allowedMfaMethods.has('2fa-email'),
        otp: response.allowedMfaMethods.has('2fa-otp'),
      },
      emailChange: {
        allowed: !isSsoManaged,
        blockedReason: isSsoManaged ? 'SSO_MANAGED' : null,
      },
    };
  });
  sendJson(res, loginConfiguration);
});

const beginOtpEnrollment = createRoute(routeDefinition.beginOtpEnrollment.validators, async ({ user }, req, res) => {
  // Refuse before minting a secret so a member whose team disallows authenticator apps is not
  // walked through a set-up that the save step would reject anyway
  await checkMfaActionAllowedOrThrow(user, '2fa-otp', 'enable');
  sendJson(res, await beginTotpEnrollment(req.session, user.id));
});

const saveOtpAuthFactor = createRoute(routeDefinition.saveOtpAuthFactor.validators, async ({ body, user }, req, res) => {
  try {
    const { code } = body;
    const authFactors = await createOrUpdateOtpAuthFactor(user, await consumeTotpEnrollmentOnceOrThrow(req.session, user.id, code));
    sendJson(res, authFactors);

    await notifyAuthenticationChanged(user, 'A new 2FA method has been added to your account', {
      heading: 'Authenticator app added',
    });

    createUserActivityFromReq(req, res, {
      action: '2FA_SETUP',
      method: '2FA-OTP',
      success: true,
    });
  } catch (ex) {
    createUserActivityFromReqWithError(req, res, ex, {
      action: '2FA_SETUP',
      method: '2FA-OTP',
      success: false,
    });
    if (ex instanceof InvalidVerificationToken) {
      throw new UserFacingError('Your verification code is invalid or has expired. Please try again.');
    }
    if (ex instanceof AuthError) {
      throw ex;
    }
    throw new UserFacingError('There was an error setting up the 2FA method');
  }
});

const toggleEnableDisableAuthFactorRoute = createRoute(
  routeDefinition.toggleEnableDisableAuthFactor.validators,
  async ({ params, user }, req, res) => {
    const { type, action } = params;
    try {
      const authFactors = await toggleEnableDisableAuthFactor(user, type, action);
      sendJson(res, authFactors);

      const emailAction = action === 'enable' ? 'enabled' : 'disabled';
      if (type === '2fa-email') {
        await notifyAuthenticationChanged(user, `Email 2FA has been ${emailAction}`, {
          heading: `Email 2FA has been ${emailAction}`,
        });
      } else if (type === '2fa-otp') {
        await notifyAuthenticationChanged(user, `Authenticator app 2FA has been ${emailAction}`, {
          heading: `Authenticator app 2FA has been ${emailAction}`,
        });
      }

      createUserActivityFromReq(req, res, {
        action: action === 'enable' ? '2FA_ACTIVATE' : '2FA_DEACTIVATE',
        method: type.toUpperCase(),
        success: true,
      });
    } catch (ex) {
      createUserActivityFromReqWithError(req, res, ex, {
        action: action === 'enable' ? '2FA_ACTIVATE' : '2FA_DEACTIVATE',
        method: type.toUpperCase(),
        success: false,
      });
      if (ex instanceof AuthError) {
        throw ex;
      }
      throw new UserFacingError(`There was an error ${action === 'enable' ? 'enabling' : 'disabling'} the authentication factor`);
    }
  },
);

const deleteAuthFactorRoute = createRoute(routeDefinition.deleteAuthFactor.validators, async ({ params, user }, req, res) => {
  const { type } = params;
  try {
    const authFactors = await deleteAuthFactor(user, type);
    sendJson(res, authFactors);

    await notifyAuthenticationChanged(user, 'Two-factor authentication method removed', {
      heading: 'An authentication method has been removed',
    });

    createUserActivityFromReq(req, res, {
      action: '2FA_REMOVAL',
      method: type.toUpperCase(),
      success: true,
    });
  } catch (ex) {
    createUserActivityFromReqWithError(req, res, ex, {
      action: '2FA_REMOVAL',
      method: type?.toUpperCase(),
      success: false,
    });
    if (ex instanceof AuthError) {
      throw ex;
    }
    throw new UserFacingError('There was an error removing the authentication factor');
  }
});

const unlinkIdentity = createRoute(routeDefinition.unlinkIdentity.validators, async ({ query, user }, req, res) => {
  try {
    const { provider, providerAccountId } = query;

    // Atomically remove the identity and revoke sessions/tokens authenticated via it so an
    // attacker with a stolen OAuth session loses access when the legitimate user unlinks.
    // The current session is preserved so the user stays signed in on the device unlinking.
    await removeIdentityFromUser(user.id, provider, providerAccountId, req.session.id);
    const updatedUser = await userDbService.findUserWithIdentitiesById(user.id);

    sendJson(res, updatedUser);

    await notifyAuthenticationChanged(user, 'An linked identity has been removed from your account', {
      heading: 'An linked identity has been removed from your account',
      additionalTextSegments: [`The ${provider} identity has been removed from your account.`, 'You can link a new identity at any time.'],
    });

    createUserActivityFromReq(req, res, {
      action: 'UNLINK_IDENTITY',
      method: provider.toUpperCase(),
      success: true,
    });
  } catch (ex) {
    createUserActivityFromReqWithError(req, res, ex, {
      action: 'UNLINK_IDENTITY',
      method: query?.provider?.toUpperCase(),
      success: false,
    });

    throw new UserFacingError('There was an error unlinking the account');
  }
});

const deleteAccount = createRoute(routeDefinition.deleteAccount.validators, async ({ body, user, requestId }, req, res) => {
  try {
    const reason = body.reason;
    let billingResultsJson = '';
    let billingPortalLinkText = '';

    if (await userDbService.hasTeamMembership(user.id)) {
      throw new UserFacingError('You cannot delete your account while you are a member of a team. Contact support for assistance.');
    }

    const userWithSubscriptions = await userDbService.findByIdWithSubscriptions(user.id);
    if (userWithSubscriptions.billingAccount?.customerId) {
      const results = await stripeService.cancelAllSubscriptions({
        customerId: userWithSubscriptions.billingAccount.customerId,
        userId: user.id,
      });
      if (!results.success || results.errors.length) {
        getLogger().error({ requestId, results }, '[ACCOUNT DELETE][SUBSCRIPTION CANCELLATION FAILED]');
        throw new UserFacingError(
          'We could not confirm cancellation of all subscriptions. Your account was not deleted. Please try again or contact support@getjetstream.app.',
        );
      }
      billingResultsJson = JSON.stringify(results);
      billingPortalLinkText = `If you need to access any of your billing information or history, you can continue to do so here: ${ENV.STRIPE_BILLING_PORTAL_LINK}`;
      getLogger().info({ requestId, results }, '[ACCOUNT DELETE][CANCEL SUBSCRIPTIONS]');
    }

    await userDbService.deleteUserAndAllRelatedData(user.id);
    // Account deletion cascades to sessions and device tokens. Evict cached tokens and close sockets.
    notifySessionsRevoked({ type: 'user', userId: user.id });
    // Destroy session - don't wait for response
    req.session.destroy((error) => {
      if (error) {
        getLogger().error({ requestId, err: error }, '[ACCOUNT DELETE][ERROR DESTROYING SESSION]');
      }
    });

    try {
      await sendGoodbyeEmail(user.email, billingPortalLinkText);
      await sendInternalAccountDeletionEmail(user.id, reason, billingResultsJson);
    } catch (ex) {
      getLogger().error('[ACCOUNT DELETE][ERROR SENDING EMAIL SUMMARY] %s', getErrorMessage(ex));
    }

    createUserActivityFromReq(req, res, {
      action: 'DELETE_ACCOUNT',
      method: 'USER_PROFILE',
      email: user.email,
      success: true,
    });

    sendJson(res);
  } catch (ex) {
    createUserActivityFromReqWithError(req, res, ex, {
      action: 'DELETE_ACCOUNT',
      method: 'USER_PROFILE',
      email: user.email,
      success: false,
    });

    if (ex instanceof UserFacingError) {
      throw ex;
    }
    if (ex.isAxiosError) {
      const error: AxiosError = ex;
      if (error.response && error.response.data) {
        getLogger().error({ err: ex }, '[ACCOUNT DELETE][FATAL ERROR] %o', error.response.data);
      } else if (error.request) {
        getLogger().error({ err: ex }, '[ACCOUNT DELETE][FATAL ERROR] %s', error.message || 'An unknown error has occurred.');
      }
    }
    throw new UserFacingError('There was a problem deleting your account, contact support@getjetstream.app for assistance.');
  }
});
