import { ENV, getLogger } from '@jetstream/api-config';
import {
  acceptTos,
  assertActiveStepUpGrantOrThrow,
  AuthError,
  beginTotpEnrollment,
  checkStepUpAuthOrThrow,
  claimExistingAccountNotice,
  clearIdentityLinkIntent,
  clearOauthCookies,
  clearSecondFactorAttempts,
  consumeIdentityLinkIntentOrThrow,
  consumeTotpEnrollmentOnceOrThrow,
  createBoundOauthStateCookie,
  createOrUpdateOtpAuthFactor,
  createRememberDevice,
  createSamlRequestCookie,
  createUserActivityFromReq,
  createUserActivityFromReqWithError,
  CURRENT_TOS_VERSION,
  discoverSsoConfigByDomain,
  EMAIL_VERIFICATION_TOKEN_DURATION_HOURS,
  EmailDomainNotAllowed,
  ensureAuthError,
  ExpiredVerificationToken,
  generatePasswordResetToken,
  generateRandomCode,
  generateRandomString,
  getApiAddressFromReq,
  getAuthorizationUrl,
  getCookieConfig,
  getLoginConfiguration,
  getTeamLoginConfigWithSso,
  handleSignInOrRegistration,
  handleSsoLogin,
  hasRememberDeviceRecord,
  IdentityLinkingNotAllowed,
  initSession,
  InvalidAction,
  InvalidParameters,
  InvalidProvider,
  InvalidSession,
  InvalidVerificationToken,
  isEmailDomainBlocked,
  linkIdentityToUser,
  getProviders as listProviders,
  MAX_VERIFICATION_ATTEMPTS,
  oidcService,
  PASSWORD_RESET_DURATION_MINUTES,
  PLACEHOLDER_USER_ID,
  ProviderEmailNotVerified,
  ProviderNotAllowed,
  reserveSecondFactorAttemptOrThrow,
  resetUserPassword,
  samlService,
  saveVerifiedPasswordSessionOrThrow,
  setUserEmailVerified,
  startIdentityLinkIntent,
  StepUpAuthRequiredError,
  timingSafeStringCompare,
  TOKEN_DURATION_MINUTES,
  TooManyVerificationAttempts,
  validateCallback,
  validateRedirectUrl,
  VerifiedCredential,
  verifyBoundOauthStateCookie,
  verifyCSRFFromRequestOrThrow,
  verifySamlRequestCookie,
  verifyTotpCodeOnceOrThrow,
  type PendingSamlRequest,
  type SamlRequestOrigin,
} from '@jetstream/auth/server';
import {
  CookieOptions,
  OauthProviderType,
  OauthProviderTypeSchema,
  Provider,
  ProviderKeysSchema,
  ProvidersSchema,
  SsoProviderTypeSchema,
  STEP_UP_AUTH_REQUIRED_ERROR_TYPE,
  StepUpNonceSchema,
  UserProfileSession,
} from '@jetstream/auth/types';
import {
  sendAuthenticationChangeConfirmation,
  sendEmailVerification,
  sendExistingAccountSignupNotice,
  sendPasswordReset,
  sendVerificationCode,
  sendWelcomeEmail,
} from '@jetstream/email';
import type { OidcConfiguration, SamlConfiguration } from '@jetstream/prisma';
import { HTTP } from '@jetstream/shared/constants';
import { ensureBoolean, getErrorMessage, getErrorMessageAndStackObj } from '@jetstream/shared/utils';
import { Maybe, PasswordSchema } from '@jetstream/types';
import { parseCookie } from 'cookie';
import { addHours } from 'date-fns/addHours';
import { addMinutes } from 'date-fns/addMinutes';
import type express from 'express';
import { z } from 'zod';
import { findActiveTeamIdForUser } from '../db/user.db';
import { revokeSessionsNotAllowedAfterTeamJoin } from '../services/team.service';
import type { Request, Response } from '../types/route.types';
import { redirect, sendJson, setCsrfCookie } from '../utils/response.handlers';
import { createRoute, RouteValidator } from '../utils/route.utils';
import { disconnectSocketsForSession } from './socket.controller';

/**
 * Normalize a post-login redirect candidate (from a cookie, query string, or SAML RelayState):
 * prefix relative paths with the client URL, and collapse the occasional `/app/app` path that
 * shows up from the frontend. Output is still passed through `validateRedirectUrl` at the call site.
 */
function normalizeRedirectCandidate(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const absolute = value.startsWith('/') ? `${ENV.JETSTREAM_CLIENT_URL}${value}` : value;
  return absolute.replace('/app/app', '/app');
}

/**
 * Linking an identity is an account-management action, so it needs a fully established session: a verified
 * email address and no login gate still open. Registering with someone else's address leaves the account
 * unverified with the session still pending, and letting that session attach an identity would plant a
 * login the attacker controls on an account the real owner later verifies and uses.
 */
function throwIfSessionCannotLinkIdentity(req: Pick<Request<unknown, unknown, unknown>, 'session'>) {
  const { user, pendingVerification, pendingMfaEnrollment, pendingTosAcceptance } = req.session;
  if (!user || user.id === PLACEHOLDER_USER_ID || !user.emailVerified) {
    throw new InvalidSession('Cannot link an identity until the email address is verified');
  }
  // Any non-nullish pendingVerification counts as open, the same rule checkAuth applies to every route
  if (pendingVerification || pendingMfaEnrollment || pendingTosAcceptance) {
    throw new InvalidSession('Cannot link an identity until sign in is complete');
  }
}

/**
 * Where an account link that needs the user to verify their identity again is sent: back to the profile
 * page, which explains what happened. The user is signed in throughout, so the login page (where every
 * other failure in these handlers ends up) would be the wrong place and the wrong message.
 */
function getIdentityLinkReverifyUrl() {
  return `${ENV.JETSTREAM_CLIENT_URL}/profile?${new URLSearchParams({ linkError: STEP_UP_AUTH_REQUIRED_ERROR_TYPE }).toString()}`;
}

/**
 * Resolve the signed-in user's active team login configuration from Postgres instead of trusting
 * `req.session.user.teamMembership`, which can be stale when a user joins a team or changes status
 * after their session was issued.
 */
async function getActiveTeamLoginConfigurationForUser(userId: string) {
  const teamId = await findActiveTeamIdForUser(userId);
  return teamId ? getLoginConfiguration({ teamId }) : null;
}

/**
 * A placeholder session comes from signing up with an address that already has an account, so the owner of
 * the inbox is told they already have one instead of being sent a code the session could never use.
 *
 * Never throws - whether this email went out must not change the response to the sign up.
 */
async function notifyExistingAccountOwner(email: string) {
  try {
    if (await claimExistingAccountNotice(email)) {
      await sendExistingAccountSignupNotice(email);
    }
  } catch (ex) {
    getLogger().error(getErrorMessageAndStackObj(ex), '[AUTH][PLACEHOLDER_USER][ERROR] Error sending existing account notice');
  }
}

export const routeDefinition = {
  logout: {
    controllerFn: () => logout,
    validators: {
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  getProviders: {
    controllerFn: () => getProviders,
    responseType: ProvidersSchema,
    validators: {
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  getCsrfToken: {
    controllerFn: () => getCsrfToken,
    responseType: z.object({ csrfToken: z.string() }),
    validators: {
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  getSession: {
    controllerFn: () => getSession,
    responseType: z.object({
      isLoggedIn: z.boolean(),
      email: z.email().nullable(),
      pendingVerifications: z
        .array(z.enum(['email', '2fa-otp', '2fa-email']))
        .nullable()
        .or(z.literal(false)),
      isVerificationExpired: z.boolean(),
      pendingTosAcceptance: z.boolean(),
      currentTosVersion: z.string(),
      canRememberDevice: z.boolean(),
    }),
    validators: {
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  signin: {
    controllerFn: () => signin,
    validators: {
      params: z.object({ provider: OauthProviderTypeSchema }),
      query: z.object({ returnUrl: z.string().nullish(), isAccountLink: z.literal('true').nullish() }),
      body: z.object({ csrfToken: z.string(), callbackUrl: z.string().url(), stepUpNonce: StepUpNonceSchema }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  callback: {
    controllerFn: () => callback,
    responseType: z.object({ error: z.boolean(), redirect: z.string() }).nullable(),
    validators: {
      query: z.looseObject({ returnUrl: z.string().optional() }),
      params: z.object({ provider: ProviderKeysSchema }),
      body: z.union([
        z.discriminatedUnion('action', [
          z.object({
            action: z.literal('login'),
            csrfToken: z.string(),
            captchaToken: z.string().nullish(),
            email: z.email().max(255).toLowerCase(),
            password: z.string().min(8).max(255), // Keep lenient for login (existing users)
          }),
          z.object({
            action: z.literal('register'),
            csrfToken: z.string(),
            captchaToken: z.string().nullish(),
            email: z.email().max(255).toLowerCase(),
            name: z.string().min(1).max(255).trim(),
            password: PasswordSchema,
            tosVersion: z.literal(CURRENT_TOS_VERSION),
          }),
        ]),
        z.object({}).nullish(),
      ]),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  verification: {
    controllerFn: () => verification,
    responseType: z.object({ error: z.boolean(), redirect: z.string() }).nullable(),
    validators: {
      body: z.object({
        csrfToken: z.string(),
        captchaToken: z.string().nullish(),
        rememberDevice: z
          .union([z.enum(['true', 'false']), z.boolean()])
          .nullish()
          .transform(ensureBoolean),
        code: z.string(),
        type: z.enum(['email', '2fa-otp', '2fa-email']),
      }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  resendVerification: {
    controllerFn: () => resendVerification,
    responseType: z.object({ error: z.boolean() }).nullable(),
    validators: {
      body: z.object({ captchaToken: z.string().nullish(), csrfToken: z.string(), type: z.enum(['email', '2fa-email']) }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  requestPasswordReset: {
    controllerFn: () => requestPasswordReset,
    responseType: z.object({ error: z.boolean() }).nullable(),
    validators: {
      body: z.object({ captchaToken: z.string().nullish(), email: z.string().toLowerCase(), csrfToken: z.string() }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  validatePasswordReset: {
    controllerFn: () => validatePasswordReset,
    responseType: z.object({ error: z.boolean() }).nullable(),
    validators: {
      body: z.object({
        email: z.email().toLowerCase(),
        token: z.uuid(),
        password: PasswordSchema,
        csrfToken: z.string(),
        captchaToken: z.string().nullish(),
      }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  getOtpEnrollmentData: {
    controllerFn: () => getOtpEnrollmentData,
    responseType: z.object({ secretToken: z.string(), imageUri: z.string(), uri: z.string() }),
    validators: {
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  enrollOtpFactor: {
    controllerFn: () => enrollOtpFactor,
    responseType: z.object({ error: z.boolean(), redirectUrl: z.string() }).nullable(),
    validators: {
      body: z.object({
        code: z.string().min(6).max(6),
        csrfToken: z.string(),
      }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  // SSO Routes
  discoverSso: {
    controllerFn: () => discoverSso,
    validators: {
      body: z.object({ csrfToken: z.string(), email: z.email().toLowerCase() }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  startSso: {
    controllerFn: () => startSso,
    validators: {
      body: z.object({ csrfToken: z.string(), email: z.email().toLowerCase() }),
      query: z.object({ returnUrl: z.string().optional() }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  handleSamlCallback: {
    controllerFn: () => handleSamlCallback,
    validators: {
      params: z.object({ teamId: z.uuid() }),
      body: z.object({ SAMLResponse: z.string(), RelayState: z.string().optional() }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  initiateSamlLogin: {
    controllerFn: () => initiateSamlLogin,
    validators: {
      params: z.object({ teamId: z.uuid() }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  getSamlMetadata: {
    controllerFn: () => getSamlMetadata,
    validators: {
      params: z.object({ teamId: z.uuid() }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  handleOidcCallback: {
    controllerFn: () => handleOidcCallback,
    validators: {
      params: z.object({ teamId: z.uuid() }),
      query: z.object({}).loose(),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  initiateOidcLogin: {
    controllerFn: () => initiateOidcLogin,
    validators: {
      params: z.object({ teamId: z.uuid() }),
      // An identity provider may say who is logging in (OIDC third-party initiated login). It is optional and only a hint.
      query: z.object({ login_hint: z.string().optional().catch(undefined) }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  acceptTerms: {
    controllerFn: () => acceptTerms,
    responseType: z.object({ error: z.boolean(), redirect: z.string() }).nullable(),
    validators: {
      body: z.object({ csrfToken: z.string(), tosVersion: z.literal(CURRENT_TOS_VERSION) }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
};

const logout = createRoute(routeDefinition.logout.validators, async ({}, req, res) => {
  const sessionId = req.session.id;
  req.session.destroy((err) => {
    if (err) {
      getLogger().error({ err }, '[AUTH][LOGOUT][ERROR] Error destroying session');
    }
    disconnectSocketsForSession(sessionId);
    redirect(res, ENV.JETSTREAM_SERVER_URL);
  });
});

const getProviders = createRoute(routeDefinition.getProviders.validators, async ({}, _, res, next) => {
  try {
    const providers = listProviders();

    sendJson(res, providers);
  } catch (ex) {
    next(ensureAuthError(ex));
  }
});

const getCsrfToken = createRoute(routeDefinition.getCsrfToken.validators, async (_, __, res, next) => {
  try {
    const csrfToken = setCsrfCookie(res);
    sendJson(res, { csrfToken });
  } catch (ex) {
    next(ensureAuthError(ex));
  }
});

const getSession = createRoute(routeDefinition.getSession.validators, async (_, req, res, next) => {
  try {
    let isVerificationExpired = false;

    if (req.session.pendingVerification?.some(({ exp }) => exp && exp <= new Date().getTime())) {
      isVerificationExpired = true;
    }

    sendJson(res, {
      isLoggedIn: !!req.session.user && !req.session.pendingVerification?.length && !req.session.pendingTosAcceptance,
      email:
        req.session.user?.email && req.session.pendingVerification?.some(({ type }) => type === 'email' || type === '2fa-email')
          ? req.session.user.email
          : null,
      pendingVerifications: req.session.pendingVerification?.map(({ type }) => type) || false,
      isVerificationExpired,
      pendingTosAcceptance: !!req.session.pendingTosAcceptance,
      currentTosVersion: CURRENT_TOS_VERSION,
      // The verify page uses this to hide the "Remember this device" option rather than offer a choice that would
      // have no effect. The SSO callbacks never consult a remembered device, because a team that turns on
      // `ssoRequireMfa` wants the factor every time, and a device is not remembered before a required
      // authenticator is enrolled.
      canRememberDevice: !SsoProviderTypeSchema.safeParse(req.session.provider).success && !req.session.pendingMfaEnrollment,
    });
  } catch (ex) {
    next(ensureAuthError(ex));
  }
});

/**
 * For OAuth:
 * * Get Authorization URL, set cookies, and redirect
 * For Magic Link:
 * * Potentially supported in the future
 * For Credentials
 * * Not Used
 */
const signin = createRoute(routeDefinition.signin.validators, async ({ body, params, query, setCookie }, req, res, next) => {
  let provider: Provider | null = null;
  try {
    const { isAccountLink, returnUrl } = query;
    const { csrfToken, stepUpNonce } = body;

    const providers = listProviders();

    await verifyCSRFFromRequestOrThrow(csrfToken, req.headers.cookie || '');
    const cookieConfig = getCookieConfig(ENV.USE_SECURE_COOKIES);

    provider = providers[params.provider];
    if (provider.type === 'oauth') {
      clearOauthCookies(res);

      if (isAccountLink) {
        if (!req.session.user) {
          throw new InvalidSession('Cannot link account without an active session');
        }
        throwIfSessionCannotLinkIdentity(req);
        // A stolen session must not be able to attach its own Google or Salesforce account
        checkStepUpAuthOrThrow(req, stepUpNonce);

        const loginConfiguration = await getActiveTeamLoginConfigurationForUser(req.session.user.id);
        if (loginConfiguration && !loginConfiguration.allowIdentityLinking) {
          throw new IdentityLinkingNotAllowed();
        }
        setCookie(cookieConfig.linkIdentity.name, 'true', cookieConfig.linkIdentity.options);
      }

      const { authorizationUrl, code_verifier, state, nonce } = await getAuthorizationUrl(provider.provider as OauthProviderType);
      // The session, not the link cookie, is what tells the callback this is a link (see consumeIdentityLinkIntentOrThrow).
      // An ordinary sign-in drops any link left in flight so its own callback can never be treated as one.
      if (isAccountLink) {
        startIdentityLinkIntent(req, { provider: provider.provider as OauthProviderType, state });
      } else {
        clearIdentityLinkIntent(req);
      }
      if (code_verifier) {
        setCookie(cookieConfig.pkceCodeVerifier.name, code_verifier, cookieConfig.pkceCodeVerifier.options);
      }
      setCookie(
        cookieConfig.state.name,
        createBoundOauthStateCookie(ENV.JETSTREAM_SESSION_SECRET, { state, provider: provider.provider, teamId: null }),
        cookieConfig.state.options,
      );
      if (nonce) {
        setCookie(cookieConfig.nonce.name, nonce, cookieConfig.nonce.options);
      }
      if (returnUrl) {
        setCookie(cookieConfig.returnUrl.name, returnUrl, cookieConfig.returnUrl.options);
      }

      createUserActivityFromReq(req, res, {
        action: isAccountLink ? 'LINK_IDENTITY_INIT' : 'OAUTH_INIT',
        method: provider.provider.toUpperCase(),
        success: true,
      });
      if (isAccountLink) {
        // The redirect is otherwise sent while the session is still being written, and the callback refuses a link
        // whose intent it cannot find. A fast provider round trip must not get back before the intent is stored.
        await new Promise<void>((resolve, reject) => req.session.save((err) => (err ? reject(err) : resolve())));
      }
      redirect(res, authorizationUrl.toString());
      return;
    }

    throw new InvalidAction(`Can only sign in with OAuth providers. isAccountLink=${isAccountLink}, provider:${JSON.stringify(provider)}`);
  } catch (ex) {
    createUserActivityFromReqWithError(req, res, ex, {
      action: query?.isAccountLink ? 'LINK_IDENTITY_INIT' : 'OAUTH_INIT',
      method: provider?.provider?.toUpperCase(),
      success: false,
    });

    // ensureAuthError would replace this with a generic AuthError, which sends the user to the login page
    if (ex instanceof StepUpAuthRequiredError) {
      // The profile page posts a form here, so the browser is navigating and would otherwise be left on a JSON body
      const isJson = (req.get(HTTP.HEADERS.ACCEPT) || '').includes(HTTP.CONTENT_TYPE.JSON);
      if (isJson) {
        next(ex);
      } else {
        redirect(res, getIdentityLinkReverifyUrl());
      }
      return;
    }

    next(ensureAuthError(ex));
  }
});

/**
 * An SSO login that still has a verification, enrollment or terms step ahead of it finishes in a later request, and
 * those steps read their destination from this cookie. SAML carries it in RelayState, which only its callback sees.
 */
function keepReturnUrlForPendingLoginSteps(
  { pendingVerification, pendingMfaEnrollment, pendingTosAcceptance }: Request<unknown, unknown, unknown>['session'],
  returnUrl: string,
  setCookie: (name: string, value: string, options: CookieOptions) => void,
) {
  if (pendingVerification?.length || pendingMfaEnrollment || pendingTosAcceptance) {
    const { redirectUrl } = getCookieConfig(ENV.USE_SECURE_COOKIES);
    setCookie(redirectUrl.name, returnUrl, redirectUrl.options);
  }
}

/**
 * Tells the account owner a login provider was attached to their account. Fire-and-forget: a mail failure must never
 * block the sign in or the link, but it is logged so a gap in the audit trail is visible.
 */
function notifyIdentityLinked(email: string, provider: string) {
  const providerName = provider.charAt(0).toUpperCase() + provider.slice(1);
  sendAuthenticationChangeConfirmation(email, `${providerName} was linked to your Jetstream account`, {
    heading: `${providerName} sign-in added`,
    additionalTextSegments: [
      `Your ${providerName} account can now be used to sign in to your Jetstream account.`,
      'If this was not you, sign in to Jetstream, remove the linked account from your profile, and change your password.',
    ],
  }).catch((ex) => {
    getLogger().error({ ...getErrorMessageAndStackObj(ex), provider }, '[AUTH][LINK_IDENTITY] Failed to send identity linked notification');
  });
}

/**
 * FIXME: This should probably be broken up and logic moved to the auth service
 */
const callback = createRoute(
  routeDefinition.callback.validators,
  async ({ body, params, query, setCookie, clearCookie }, req, res, next) => {
    let provider: Provider | null = null;
    let isIdentityLinkAttempt = false;
    try {
      const cookieConfig = getCookieConfig(ENV.USE_SECURE_COOKIES);
      const { returnUrl: returnUrlQuery } = query;

      if (returnUrlQuery) {
        setCookie(cookieConfig.returnUrl.name, returnUrlQuery, cookieConfig.returnUrl.options);
      }

      const providers = listProviders();

      provider = providers[params.provider];
      if (!provider) {
        throw new InvalidParameters('Missing provider');
      }

      let isNewUser = false;
      let verifiedCredential: Maybe<VerifiedCredential>;
      const {
        pkceCodeVerifier,
        state: stateCookie,
        nonce,
        linkIdentity: linkIdentityCookie,
        returnUrl: returnUrlCookie,
        rememberDevice,
        redirectUrl: redirectUrlCookie,
        teamInviteState,
      } = getCookieConfig(ENV.USE_SECURE_COOKIES);
      const cookies = req.headers.cookie ? parseCookie(req.headers.cookie) : {};
      clearOauthCookies(res);

      const returnUrl = returnUrlQuery || cookies[returnUrlCookie.name] || null;

      let teamInvite: Maybe<{ token: string; teamId: string }>;
      if (cookies[teamInviteState.name]) {
        const teamInviteParams = new URLSearchParams(cookies[teamInviteState.name]);
        const token = teamInviteParams.get('token');
        const teamId = teamInviteParams.get('teamId');
        if (token && teamId) {
          teamInvite = { token, teamId };
        }
      }

      if (provider.type === 'oauth') {
        // oauth flow
        // Validate required cookies exist before calling OAuth library
        const pkce = cookies[pkceCodeVerifier.name];
        if (!pkce) {
          throw new InvalidSession('Missing PKCE code verifier - invalid OAuth flow. Please start the login process again.');
        }

        const rawStateCookie = cookies[stateCookie.name];
        if (!rawStateCookie) {
          throw new InvalidSession('Missing OAuth state - invalid OAuth flow. Please start the login process again.');
        }

        const expectedState = verifyBoundOauthStateCookie(ENV.JETSTREAM_SESSION_SECRET, rawStateCookie, {
          provider: provider.provider,
          teamId: null,
        });
        if (!expectedState) {
          throw new InvalidSession('Invalid OAuth state - invalid OAuth flow. Please start the login process again.');
        }

        // Validate OAuth callback has required parameters
        const queryParams = new URLSearchParams(query as Record<string, string>);
        if (!queryParams.has('code') && !queryParams.has('error')) {
          throw new InvalidParameters('Missing OAuth callback parameters. Please start the login process again.');
        }

        // Decided before the provider's response is validated so the link intent is spent even if that fails
        const linkRequested = cookies[linkIdentityCookie.name] === 'true';
        isIdentityLinkAttempt = linkRequested || !!req.session.pendingIdentityLink;
        const isIdentityLink = consumeIdentityLinkIntentOrThrow(req, {
          provider: provider.provider as OauthProviderType,
          state: expectedState,
          linkRequested,
        });

        const { userInfo } = await validateCallback(
          provider.provider as OauthProviderType,
          queryParams,
          pkce,
          expectedState,
          // Providers that support PKCE are not sent a nonce, and an empty cookie value must be treated as no nonce
          cookies[nonce.name] || undefined,
        );

        if (!userInfo.email) {
          throw new InvalidParameters('Missing email from OAuth provider');
        }

        // Only standard Salesforce users can sign in. Other user types (Experience Cloud / external users) are not
        // tied to a verified mailbox the way standard users are, so their email claim must never identify a Jetstream account.
        if (provider.provider === 'salesforce' && typeof userInfo.user_type === 'string' && userInfo.user_type !== 'STANDARD') {
          getLogger().warn({ userType: userInfo.user_type }, '[AUTH][OAUTH] Rejected Salesforce sign in from a non-standard user type');
          throw new InvalidParameters('Only standard Salesforce users can sign in with Salesforce');
        }

        const providerUser = {
          id: userInfo.sub,
          email: userInfo.email,
          emailVerified: userInfo.email_verified ?? false,
          givenName: userInfo.given_name,
          familyName: userInfo.family_name,
          username: userInfo.preferred_username || (userInfo.username as string | undefined) || userInfo.email,
          name:
            userInfo.name ??
            (userInfo.given_name && userInfo.family_name ? `${userInfo.given_name} ${userInfo.family_name}` : userInfo.email),
          picture: (userInfo.picture_thumbnail as string | undefined) || userInfo.picture,
        };

        /**
         * IDENTITY LINKING
         * If this session started the link from a verified tab (see consumeIdentityLinkIntentOrThrow)
         * link and redirect to profile page
         */
        if (isIdentityLink) {
          if (!req.session.user) {
            throw new InvalidSession('Cannot link account without an active session');
          }
          throwIfSessionCannotLinkIdentity(req);
          // The browser has been through the provider and back, so the tab's nonce is gone; the session grant must still be live
          assertActiveStepUpGrantOrThrow(req);
          const loginConfiguration = await getActiveTeamLoginConfigurationForUser(req.session.user.id);

          const providerAllowed = !loginConfiguration || loginConfiguration.allowedProviders.has(provider.provider);

          if (!providerAllowed) {
            throw new ProviderNotAllowed(`Provider ${provider.provider} is not allowed for user ${userInfo.email}`);
          }

          if (loginConfiguration && !loginConfiguration?.allowIdentityLinking) {
            throw new IdentityLinkingNotAllowed();
          }

          if (!providerUser.emailVerified) {
            throw new ProviderEmailNotVerified();
          }

          await linkIdentityToUser({
            userId: req.session.user.id,
            provider: provider.provider,
            providerUser,
            // from the insert, so re-linking an identity this user already has sends nothing
            onIdentityLinked: ({ email, provider: linkedProvider }) => notifyIdentityLinked(email, linkedProvider),
          });
          createUserActivityFromReq(req, res, {
            action: 'LINK_IDENTITY',
            method: provider.provider.toUpperCase(),
            success: true,
          });
          const validatedReturnUrl = validateRedirectUrl(
            normalizeRedirectCandidate(returnUrl ?? undefined),
            [ENV.JETSTREAM_CLIENT_URL, ENV.JETSTREAM_SERVER_URL],
            `${ENV.JETSTREAM_CLIENT_URL}/profile`,
          );
          redirect(res, validatedReturnUrl);
          return;
        }

        const sessionData = await handleSignInOrRegistration({
          teamInvite,
          providerType: provider.type,
          provider: provider.provider,
          providerUser,
          // Sent from the insert rather than after this call returns: the auto-link stays committed even when a later
          // sign-in step throws, and the owner must still hear about it.
          onIdentityLinked: ({ email, provider: linkedProvider }) => notifyIdentityLinked(email, linkedProvider),
          onTeamJoined: revokeSessionsNotAllowedAfterTeamJoin,
        });
        isNewUser = sessionData.isNewUser;

        await initSession(req, sessionData);
      } else if (provider.type === 'credentials' && req.method === 'POST') {
        if (!body || !('action' in body)) {
          throw new InvalidAction('Missing action in body');
        }
        const { action, csrfToken, email, password } = body;
        await verifyCSRFFromRequestOrThrow(csrfToken, req.headers.cookie || '');

        const sessionData =
          action === 'login'
            ? await handleSignInOrRegistration({
                teamInvite,
                providerType: 'credentials',
                action,
                email,
                password,
                onTeamJoined: revokeSessionsNotAllowedAfterTeamJoin,
              })
            : await handleSignInOrRegistration({
                teamInvite,
                providerType: 'credentials',
                action,
                email,
                name: body.name,
                password,
                tosVersion: body.tosVersion,
                onTeamJoined: revokeSessionsNotAllowedAfterTeamJoin,
              });

        isNewUser = sessionData.isNewUser;
        verifiedCredential = sessionData.verifiedCredential;

        await initSession(req, sessionData);
      } else {
        throw new InvalidProvider(`Provider type ${provider.type} is not supported. Method=${req.method}`);
      }

      if (!req.session.user) {
        throw new AuthError('Session not initialized');
      }

      // Clear team invite cookies if user was added to team
      if (teamInviteState && req.session.user?.teamMembership) {
        clearCookie(teamInviteState.name, teamInviteState.options);
        clearCookie(redirectUrlCookie.name, redirectUrlCookie.options);
      }

      // check for remembered device - emailVerification cannot be bypassed, and neither can the code that comes before
      // enrolling a required authenticator
      const deviceId = cookies[rememberDevice.name];
      if (
        deviceId &&
        !req.session.pendingMfaEnrollment &&
        Array.isArray(req.session.pendingVerification) &&
        req.session.pendingVerification.length > 0 &&
        req.session.pendingVerification.find((item) => item.type !== 'email')
      ) {
        const isDeviceRemembered = await hasRememberDeviceRecord({
          userId: req.session.user.id,
          deviceId,
          ipAddress: res.locals.ipAddress || getApiAddressFromReq(req),
          userAgent: req.get('User-Agent'),
        });
        if (isDeviceRemembered) {
          req.session.emailMfaVerified = req.session.pendingVerification.some(({ type }) => type === '2fa-email');
          req.session.pendingVerification = null;
          // update cookie expiration date
          setCookie(rememberDevice.name, deviceId, rememberDevice.options);
        } else {
          // deviceId is not valid, remove cookie
          clearCookie(rememberDevice.name, rememberDevice.options);
        }
      }

      // Nothing below changes the session, which is what lets it be stored and confirmed here
      if (verifiedCredential) {
        await saveVerifiedPasswordSessionOrThrow(req, verifiedCredential);
      }

      if (Array.isArray(req.session.pendingVerification) && req.session.pendingVerification.length > 0) {
        const initialVerification = req.session.pendingVerification[0];

        // Placeholder sessions (registration with an already-registered email) never get a code - the verify flow
        // for them is a dead-end that destroys the session - so the owner of the inbox is told they already have an
        // account instead. For non-placeholder users, await delivery so failures continue to surface through the
        // existing route error handling instead of redirecting to /auth/verify when no verification message was sent.
        const isPlaceholderUser = !!req.session.sessionDetails?.isTemporary || req.session.user.id === PLACEHOLDER_USER_ID;

        if (isPlaceholderUser) {
          await notifyExistingAccountOwner(req.session.user.email);
        } else if (initialVerification.type === 'email') {
          await sendEmailVerification(req.session.user.email, initialVerification.token, EMAIL_VERIFICATION_TOKEN_DURATION_HOURS);
        } else if (initialVerification.type === '2fa-email') {
          await sendVerificationCode(req.session.user.email, initialVerification.token, TOKEN_DURATION_MINUTES);
        }

        setCsrfCookie(res);

        if (provider.type === 'oauth') {
          redirect(res, `/auth/verify`);
        } else {
          sendJson(res, { error: false, redirect: `/auth/verify` });
        }
      } else if (req.session.pendingMfaEnrollment) {
        if (provider.type === 'oauth') {
          redirect(res, `/auth/mfa-enroll`);
        } else {
          sendJson(res, { error: false, redirect: `/auth/mfa-enroll` });
        }
      } else if (req.session.pendingTosAcceptance) {
        setCsrfCookie(res);
        if (provider.type === 'oauth') {
          await new Promise<void>((resolve, reject) => req.session.save((err) => (err ? reject(err) : resolve())));
          redirect(res, `/auth/accept-terms`);
        } else {
          sendJson(res, { error: false, redirect: `/auth/accept-terms` });
        }
      } else {
        if (isNewUser) {
          await sendWelcomeEmail(req.session.user.email);
        }

        // Normalized like every other post-login candidate so a relative returnUrl becomes a same-origin
        // absolute URL before validation, instead of being re-emitted as a path the browser resolves itself
        let redirectUrl = normalizeRedirectCandidate(returnUrl ?? undefined) ?? ENV.JETSTREAM_CLIENT_URL;

        const redirectValue = cookies[redirectUrlCookie.name];
        if (!returnUrl && redirectValue) {
          redirectUrl = normalizeRedirectCandidate(redirectValue) ?? redirectUrl;
        }
        if (cookies[redirectUrlCookie.name]) {
          clearCookie(redirectUrlCookie.name, redirectUrlCookie.options);
        }

        // Validate redirect URL to prevent open redirect
        const safeRedirectUrl = validateRedirectUrl(
          redirectUrl,
          [ENV.JETSTREAM_CLIENT_URL, ENV.JETSTREAM_SERVER_URL],
          ENV.JETSTREAM_CLIENT_URL,
        );

        // No verification required
        if (provider.type === 'oauth') {
          redirect(res, safeRedirectUrl);
        } else {
          // this was an API call, client will handle redirect
          sendJson(res, { error: false, redirect: safeRedirectUrl });
        }
      }

      createUserActivityFromReq(req, res, {
        action: 'LOGIN',
        method: provider.provider.toUpperCase(),
        success: true,
      });
    } catch (ex) {
      createUserActivityFromReqWithError(req, res, ex, {
        action: isIdentityLinkAttempt ? 'LINK_IDENTITY' : 'LOGIN',
        email: body && 'email' in body ? body.email : undefined,
        method: provider?.provider?.toUpperCase(),
        success: false,
      });
      // Only an account link raises this, and the user is still signed in: send them back to the profile to
      // verify again rather than to the login page, which is where ensureAuthError's generic error would lead.
      if (ex instanceof StepUpAuthRequiredError) {
        redirect(res, getIdentityLinkReverifyUrl());
        return;
      }
      next(ensureAuthError(ex));
    }
  },
);

const verification = createRoute(
  routeDefinition.verification.validators,
  async ({ body, user, setCookie, clearCookie }, req, res, next) => {
    try {
      if (!req.session.user || !req.session.pendingVerification) {
        throw new InvalidSession('Missing user or pending verification');
      }

      const isPlaceholderUser = !!req.session.sessionDetails?.isTemporary || req.session.user.id === PLACEHOLDER_USER_ID;

      const { csrfToken, code, type } = body;
      // The emailed code before a required enrollment is not a factor the team accepts, so it cannot vouch for later logins
      const rememberDevice = body.rememberDevice && !req.session.pendingMfaEnrollment;
      const pendingVerification = req.session.pendingVerification.find((item) => item.type === type);
      let rememberDeviceId: string | undefined;

      const cookieConfig = getCookieConfig(ENV.USE_SECURE_COOKIES);

      const cookies = req.headers.cookie ? parseCookie(req.headers.cookie) : {};

      if (!pendingVerification) {
        throw new InvalidSession('Missing pending verification');
      }

      await verifyCSRFFromRequestOrThrow(csrfToken, req.headers.cookie || '');

      if (pendingVerification.exp <= new Date().getTime()) {
        throw new ExpiredVerificationToken(`Pending verification is expired: ${pendingVerification.exp}`);
      }

      // Account-wide budget, on top of the per-session counter below: a new first-factor login resets
      // the session counter, this one only resets on a successful verification. Placeholder sessions
      // never verify anything, so there is no account to charge.
      if (!isPlaceholderUser) {
        await reserveSecondFactorAttemptOrThrow(req.session.user.id);
      }

      try {
        switch (pendingVerification.type) {
          case 'email': {
            const { token } = pendingVerification;
            if (!timingSafeStringCompare(token, code)) {
              throw new InvalidVerificationToken('Provided code does not match');
            }
            if (!isPlaceholderUser) {
              req.session.user = (await setUserEmailVerified(req.session.user.id)) as UserProfileSession;
            }
            break;
          }
          case '2fa-email': {
            const { token } = pendingVerification;
            if (!timingSafeStringCompare(token, code)) {
              throw new InvalidVerificationToken('Provided code does not match');
            }
            rememberDeviceId = rememberDevice ? generateRandomString(32) : undefined;
            break;
          }
          case '2fa-otp': {
            await verifyTotpCodeOnceOrThrow(req.session.user.id, code);
            rememberDeviceId = rememberDevice ? generateRandomString(32) : undefined;
            break;
          }
          default: {
            throw new InvalidVerificationToken(`Invalid verification type`);
          }
        }
      } catch (verifyEx) {
        // Only bad-code errors count against the attempt budget; session/CSRF/expired errors bail early above.
        if (verifyEx instanceof InvalidVerificationToken) {
          const nextAttempts = (req.session.pendingVerificationAttempts ?? 0) + 1;
          if (nextAttempts >= MAX_VERIFICATION_ATTEMPTS) {
            // Capture before destroy so the audit row for the abuse event remains attributable.
            const userIdForAudit = req.session.user?.id;
            getLogger().warn(
              {
                userId: userIdForAudit,
                email: req.session.user?.email,
                type: pendingVerification.type,
                attempts: nextAttempts,
              },
              '[AUTH][VERIFY][TOO_MANY_ATTEMPTS] Session destroyed after exceeding attempt budget',
            );
            await new Promise<void>((resolve) => {
              req.session.destroy((destroyErr) => {
                if (destroyErr) {
                  getLogger().error({ err: destroyErr }, '[AUTH][TOO_MANY_ATTEMPTS][ERROR] Error destroying session');
                }
                resolve();
              });
            });
            throw new TooManyVerificationAttempts('Too many failed verification attempts', { userId: userIdForAudit });
          }
          req.session.pendingVerificationAttempts = nextAttempts;
        }
        throw verifyEx;
      }

      // Redirect back to sign in page
      if (isPlaceholderUser) {
        getLogger().info(
          '[AUTH][PLACEHOLDER_USER] User registration with placeholder user - destroying session and redirecting to login with error',
        );
        req.session.destroy((err) => {
          if (err) {
            getLogger().error({ err }, '[AUTH][PLACEHOLDER_USER][ERROR] Error destroying session');
          }
          const searchParams = new URLSearchParams({ error: 'InvalidRegistration' });
          sendJson(res, { error: false, redirect: `/auth/login/?${searchParams.toString()}` });
        });
        return;
      }

      if (rememberDeviceId) {
        await createRememberDevice({
          userId: user.id,
          deviceId: rememberDeviceId,
          ipAddress: res.locals.ipAddress || getApiAddressFromReq(req),
          userAgent: req.get('User-Agent'),
        });
        setCookie(cookieConfig.rememberDevice.name, rememberDeviceId, cookieConfig.rememberDevice.options);
      }

      req.session.emailMfaVerified = pendingVerification.type === '2fa-email' || pendingVerification.type === 'email';
      req.session.pendingVerification = null;
      req.session.pendingVerificationAttempts = 0;
      await clearSecondFactorAttempts(user.id);

      if (req.session.sendNewUserEmailAfterVerify && req.session.user) {
        req.session.sendNewUserEmailAfterVerify = undefined;
        await sendWelcomeEmail(req.session.user.email);
      }

      let redirectUrl = ENV.JETSTREAM_CLIENT_URL;

      /**
       * FIXME: if the user invite works correctly, then we don't need to redirect
       */

      const redirectValue = cookies[cookieConfig.redirectUrl.name];
      if (redirectValue) {
        redirectUrl = normalizeRedirectCandidate(redirectValue) ?? redirectUrl;
        clearCookie(cookieConfig.redirectUrl.name, cookieConfig.redirectUrl.options);
      }

      // Validate redirect URL to prevent open redirect
      const safeRedirectUrl = validateRedirectUrl(
        redirectUrl,
        [ENV.JETSTREAM_CLIENT_URL, ENV.JETSTREAM_SERVER_URL],
        ENV.JETSTREAM_CLIENT_URL,
      );

      createUserActivityFromReq(req, res, {
        action: '2FA_VERIFICATION',
        method: type.toUpperCase(),
        success: true,
      });

      if (req.session.pendingMfaEnrollment) {
        setCookie(cookieConfig.redirectUrl.name, safeRedirectUrl, cookieConfig.redirectUrl.options);
        sendJson(res, { error: false, redirect: '/auth/mfa-enroll' });
      } else {
        sendJson(res, { error: false, redirect: safeRedirectUrl });
      }
    } catch (ex) {
      createUserActivityFromReqWithError(req, res, ex, {
        action: '2FA_VERIFICATION',
        method: body?.type?.toUpperCase(),
        success: false,
      });

      next(ensureAuthError(ex));
    }
  },
);

const resendVerification = createRoute(routeDefinition.resendVerification.validators, async ({ body }, req, res, next) => {
  try {
    if (!req.session.user || !req.session.pendingVerification) {
      throw new InvalidSession('Missing user or pending verification');
    }

    const { csrfToken, type } = body;
    const pendingVerification = req.session.pendingVerification.find((item) => item.type === type);

    if (!pendingVerification) {
      throw new InvalidSession('Missing pending verification');
    }

    await verifyCSRFFromRequestOrThrow(csrfToken, req.headers.cookie || '');
    const exp = addMinutes(new Date(), TOKEN_DURATION_MINUTES).getTime();
    const token = generateRandomCode(6);

    // Resending a code issues a fresh challenge — reset the per-session attempt budget.
    req.session.pendingVerificationAttempts = 0;

    // Refresh all pending verifications
    req.session.pendingVerification = req.session.pendingVerification.map((item) => {
      switch (item.type) {
        case 'email': {
          // Matches the lifetime stated in the verification email
          return { ...item, exp: addHours(new Date(), EMAIL_VERIFICATION_TOKEN_DURATION_HOURS).getTime(), token };
        }
        case '2fa-email': {
          return { ...item, exp, token };
        }
        case '2fa-otp': {
          return { ...item, exp };
        }
        default: {
          return item;
        }
      }
    });

    // Placeholder sessions (registration with an already-registered email) get the existing account notice
    // instead of a code, see the matching branch in the callback handler for credentials login/register.
    // Fire-and-forget so both placeholder and non-placeholder branches return with comparable latency.
    const isPlaceholderUser = !!req.session.sessionDetails?.isTemporary || req.session.user.id === PLACEHOLDER_USER_ID;
    const resendVerificationEmailPromise = isPlaceholderUser
      ? notifyExistingAccountOwner(req.session.user.email)
      : (() => {
          switch (type) {
            case 'email': {
              return sendEmailVerification(req.session.user.email, token, EMAIL_VERIFICATION_TOKEN_DURATION_HOURS);
            }
            case '2fa-email': {
              return sendVerificationCode(req.session.user.email, token, TOKEN_DURATION_MINUTES);
            }
            default: {
              return Promise.resolve();
            }
          }
        })();

    void resendVerificationEmailPromise.catch((error) => {
      getLogger().error({ err: error, userId: req.session.user?.id, type }, 'Failed to resend verification message');
    });

    createUserActivityFromReq(req, res, {
      action: '2FA_RESEND_VERIFICATION',
      method: type.toUpperCase(),
      success: true,
    });

    sendJson(res, { error: false });
  } catch (ex) {
    createUserActivityFromReqWithError(req, res, ex, {
      action: '2FA_RESEND_VERIFICATION',
      method: body?.type?.toUpperCase(),
      success: false,
    });

    next(ensureAuthError(ex));
  }
});

const requestPasswordReset = createRoute(routeDefinition.requestPasswordReset.validators, async ({ body }, req, res, next) => {
  try {
    const { csrfToken, email } = body;
    await verifyCSRFFromRequestOrThrow(csrfToken, req.headers.cookie || '');

    if (res.locals.emailSendThrottled) {
      sendJson(res, { error: false });
      createUserActivityFromReq(req, res, { action: 'PASSWORD_RESET_REQUEST', method: 'UNAUTHENTICATED', email, success: false });
      return;
    }

    let success = true;
    let userId: string | undefined;

    try {
      // Throwing here (rather than returning an error) keeps the response identical to every other
      // outcome of this endpoint, which is the whole point of its design - a distinct
      // "blocked domain" response would be a new differential signal on an endpoint that is
      // deliberately uniform. The block is enforced at registration; this only stops us mailing the
      // accounts that predate it, where the send would just bounce.
      //
      // Runs for every request, including unregistered addresses, so it adds no timing difference
      // between the two paths.
      if (await isEmailDomainBlocked(email)) {
        throw new EmailDomainNotAllowed('Password reset skipped for a blocked email domain');
      }
      const { token, userId: _userId } = await generatePasswordResetToken(email);
      userId = _userId;
      // Fire-and-forget the email: awaiting the Mailgun round trip here made the response for a
      // registered email measurably slower than the immediate throw for an unregistered one,
      // which was an account-enumeration timing oracle. Not awaiting it removes that dominant
      // timing gap (the residual DB-work difference between the two paths is negligible by comparison).
      void sendPasswordReset(email, token, PASSWORD_RESET_DURATION_MINUTES).catch((error) => {
        getLogger().error({ err: error, email }, '[AUTH][PASSWORD_RESET] Failed to send password reset email');
      });
    } catch (ex) {
      getLogger().warn({ email }, `[AUTH][PASSWORD_RESET] ${getErrorMessage(ex)}`);
      success = false;
    }
    sendJson(res, { error: false });

    createUserActivityFromReq(req, res, {
      action: 'PASSWORD_RESET_REQUEST',
      method: 'UNAUTHENTICATED',
      userId,
      email,
      success,
    });
  } catch (ex) {
    getLogger().warn(getErrorMessageAndStackObj(ex), `[AUTH][PASSWORD_RESET] Fatal error when processing password reset`);
    createUserActivityFromReqWithError(req, res, ex, {
      action: 'PASSWORD_RESET_REQUEST',
      method: 'UNAUTHENTICATED',
      email: body?.email,
      success: false,
    });

    next(ensureAuthError(ex));
  }
});

const validatePasswordReset = createRoute(routeDefinition.validatePasswordReset.validators, async ({ body }, req, res, next) => {
  try {
    const { csrfToken, email, password, token } = body;
    await verifyCSRFFromRequestOrThrow(csrfToken, req.headers.cookie || '');

    const userId = await resetUserPassword(email, token, password);

    createUserActivityFromReq(req, res, {
      action: 'PASSWORD_RESET_COMPLETION',
      method: 'UNAUTHENTICATED',
      userId,
      email,
      success: true,
    });

    sendJson(res, { error: false });

    // The password is already changed and the token spent, so a failed notice must not fail the request
    void sendAuthenticationChangeConfirmation(email, 'Password change confirmation', {
      heading: 'Password changed',
    }).catch((error) => {
      getLogger().error({ err: error, userId }, '[AUTH][PASSWORD_RESET] Failed to send password change confirmation');
    });
  } catch (ex) {
    createUserActivityFromReqWithError(req, res, ex, {
      action: 'PASSWORD_RESET_COMPLETION',
      method: 'UNAUTHENTICATED',
      email: body?.email,
      success: false,
    });

    next(ensureAuthError(ex));
  }
});

/**
 * Enrollment of a required authenticator happens after the login's second factor, never instead of it.
 * A session that still has a pending verification holds only the password, and letting it register an
 * authenticator would hand whoever has that password a second factor of their own for the next login.
 */
function throwIfVerificationStillPending(req: Pick<Request<unknown, unknown, unknown>, 'session'>, res: express.Response) {
  // Any non-nullish pendingVerification counts as open, the same rule checkAuth applies to every route
  if (req.session.pendingVerification) {
    res.status(403);
    throw new InvalidAction('Verification must be completed before enrolling an authenticator');
  }
}

const getOtpEnrollmentData = createRoute(routeDefinition.getOtpEnrollmentData.validators, async ({ user }, req, res, next) => {
  try {
    if (!req.session.user) {
      throw new InvalidSession('User not set on session');
    }

    if (!req.session.pendingMfaEnrollment) {
      res.status(403);
      throw new InvalidAction('There is no pending MFA enrollment');
    }
    throwIfVerificationStillPending(req, res);

    sendJson(res, await beginTotpEnrollment(req.session, user.id));
  } catch (ex) {
    next(ensureAuthError(ex));
  }
});

const enrollOtpFactor = createRoute(routeDefinition.enrollOtpFactor.validators, async ({ body, user, clearCookie }, req, res, next) => {
  try {
    if (!req.session.user) {
      throw new InvalidSession('User not set on session');
    }

    if (!req.session.pendingMfaEnrollment) {
      res.status(403);
      throw new InvalidAction('There is no pending MFA enrollment');
    }
    throwIfVerificationStillPending(req, res);

    const cookieConfig = getCookieConfig(ENV.USE_SECURE_COOKIES);

    const cookies = req.headers.cookie ? parseCookie(req.headers.cookie) : {};

    const { csrfToken, code } = body;
    await verifyCSRFFromRequestOrThrow(csrfToken, req.headers.cookie || '');

    await createOrUpdateOtpAuthFactor(user, await consumeTotpEnrollmentOnceOrThrow(req.session, user.id, code));

    req.session.pendingMfaEnrollment = null;

    let redirectUrl = ENV.JETSTREAM_CLIENT_URL;
    const redirectValue = cookies[cookieConfig.redirectUrl.name];
    if (redirectValue) {
      redirectUrl = normalizeRedirectCandidate(redirectValue) ?? redirectUrl;
      clearCookie(cookieConfig.redirectUrl.name, cookieConfig.redirectUrl.options);
    }

    // Validate redirect URL to prevent open redirect
    const safeRedirectUrl = validateRedirectUrl(
      redirectUrl,
      [ENV.JETSTREAM_CLIENT_URL, ENV.JETSTREAM_SERVER_URL],
      ENV.JETSTREAM_CLIENT_URL,
    );

    sendJson(res, { error: false, redirectUrl: safeRedirectUrl });

    createUserActivityFromReq(req, res, {
      action: '2FA_SETUP',
      success: true,
    });

    // The authenticator is already saved, so a failed notice must not fail the request
    void sendAuthenticationChangeConfirmation(user.email, 'A new 2FA method has been added to your account', {
      heading: 'Authenticator app added',
    }).catch((error) => {
      getLogger().error({ err: error, userId: user.id }, '[AUTH][MFA_ENROLLMENT] Failed to send 2FA method added confirmation');
    });
  } catch (ex) {
    createUserActivityFromReqWithError(req, res, ex, {
      action: '2FA_SETUP',
      success: false,
    });

    next(ensureAuthError(ex));
  }
});

/**
 * SSO Controllers
 */

const discoverSso = createRoute(routeDefinition.discoverSso.validators, async ({ body }, req, res, next) => {
  const { email, csrfToken } = body;
  try {
    const domain = email.split('@')[1];

    await verifyCSRFFromRequestOrThrow(csrfToken, req.headers.cookie || '');

    const ssoConfig = await discoverSsoConfigByDomain(domain);

    if (!ssoConfig || !ssoConfig.ssoEnabled) {
      getLogger().debug({ email, ssoDiscoverSuccess: false }, '[AUTH][DISCOVER_SSO] No SSO configuration found for email domain');
      sendJson(res, { available: false });
      return;
    }

    getLogger().debug({ email, ssoDiscoverSuccess: true }, '[AUTH][DISCOVER_SSO] SSO configuration found for email domain');
    createUserActivityFromReq(req, res, {
      action: 'SSO_DISCOVER',
      method: ssoConfig.ssoProvider,
      email,
      teamId: ssoConfig.teamId,
      success: true,
    });
    sendJson(res, { available: true });
  } catch (ex) {
    getLogger().error(getErrorMessageAndStackObj(ex), '[AUTH][DISCOVER_SSO] Error discovering SSO configuration');
    createUserActivityFromReqWithError(req, res, ex, {
      action: 'SSO_DISCOVER',
      email,
      errorMessage: getErrorMessage(ex),
      success: false,
    });
    next(ensureAuthError(ex));
  }
});

type SetCookie = (name: string, value: string, options: CookieOptions) => void;
type ClearCookie = (name: string, options: CookieOptions) => void;

/**
 * Where a user confirms an SSO login themselves: the login page, opened on the step that asks for their work email.
 * `email` fills that step in so confirming takes one click, and `returnUrl` is the page the login ends on.
 */
function getSsoLoginPageUrl({ email, returnUrl, error }: { email?: string; returnUrl?: string; error?: string } = {}) {
  const searchParams = new URLSearchParams({ method: 'sso' });
  if (email) {
    searchParams.set('email', email);
  }
  if (returnUrl) {
    searchParams.set('returnUrl', returnUrl);
  }
  if (error) {
    searchParams.set('error', error);
  }
  return `/auth/login/?${searchParams}`;
}

/**
 * What an identity provider says the user's email address is, when it is only used to fill in the login page.
 * Nothing is trusted because of it: the login the user then confirms is what identifies them.
 */
function toEmailHint(candidate: unknown) {
  return z.email().max(320).safeParse(candidate).data;
}

type SamlProfile = Parameters<typeof samlService.extractUserInfo>[0];
type SamlAttributeMapping = Parameters<typeof samlService.extractUserInfo>[1];

/** A response that names no usable email address still sends the user to the login page, just without one filled in */
function getSamlEmailHint(profile: SamlProfile, attributeMapping: unknown) {
  try {
    return toEmailHint(samlService.extractUserInfo(profile, attributeMapping as SamlAttributeMapping).email);
  } catch {
    return undefined;
  }
}

/**
 * The SAML configuration of a team that currently logs in with SAML. Every SAML entry point loads it here, so that
 * none can start or accept a login for a team that has turned SSO off or moved to another provider.
 */
async function getSamlConfigurationOrThrow(teamId: string): Promise<SamlConfiguration> {
  const team = await getTeamLoginConfigWithSso(teamId);
  if (!team?.loginConfig?.ssoEnabled || team.loginConfig.ssoProvider !== 'SAML' || !team.loginConfig.samlConfiguration) {
    throw new InvalidProvider('SAML not configured for this team');
  }
  return team.loginConfig.samlConfiguration;
}

/** The OIDC counterpart of `getSamlConfigurationOrThrow` */
async function getOidcConfigurationOrThrow(teamId: string): Promise<OidcConfiguration> {
  const team = await getTeamLoginConfigWithSso(teamId);
  if (!team?.loginConfig?.ssoEnabled || team.loginConfig.ssoProvider !== 'OIDC' || !team.loginConfig.oidcConfiguration) {
    throw new InvalidProvider('OIDC not configured for this team');
  }
  return team.loginConfig.oidcConfiguration;
}

/**
 * Builds the OIDC authorization request for a team and stores what its callback needs in this browser.
 * Returns the identity provider URL to send the browser to.
 */
async function beginOidcLogin(config: OidcConfiguration, teamId: string, setCookie: SetCookie) {
  const cookieConfig = getCookieConfig(ENV.USE_SECURE_COOKIES);
  const { url, codeVerifier, state, nonce } = await oidcService.getAuthorizationUrl(config, teamId);

  setCookie(cookieConfig.pkceCodeVerifier.name, codeVerifier, cookieConfig.pkceCodeVerifier.options);
  setCookie(
    cookieConfig.state.name,
    createBoundOauthStateCookie(ENV.JETSTREAM_SESSION_SECRET, { state, provider: 'oidc', teamId }),
    cookieConfig.state.options,
  );
  setCookie(cookieConfig.nonce.name, nonce, cookieConfig.nonce.options);

  return url;
}

/**
 * Builds the SAML AuthnRequest for a team and ties it to this browser: the callback only logs in a browser
 * that holds the cookie for the request being answered. Returns the identity provider URL to send the browser to.
 */
async function beginSamlLogin(
  config: SamlConfiguration,
  { teamId, origin, returnUrl }: { teamId: string; origin: SamlRequestOrigin; returnUrl?: string },
  setCookie: SetCookie,
) {
  const { samlRequest } = getCookieConfig(ENV.USE_SECURE_COOKIES);
  const { url, requestId } = await samlService.getAuthorizationUrl(config, teamId, returnUrl);

  setCookie(samlRequest.name, createSamlRequestCookie(ENV.JETSTREAM_SESSION_SECRET, { requestId, teamId, origin }), samlRequest.options);

  return url;
}

/**
 * How long a login started from an identity provider tile is taken to be still on its way. A second response that
 * names no request inside this window is a double click or an identity provider that ignored our request, and is not
 * answered with yet another request. After it, the earlier login is taken as abandoned and a click starts a new one.
 */
const SAML_TILE_LOGIN_IN_FLIGHT_MS = 60 * 1000;

/** Whether this browser has completed an SSO login for the team before, which it remembers in a cookie */
function hasBrowserLoggedInToTeam(req: Pick<express.Request, 'headers'>, teamId: string) {
  const { ssoTeam } = getCookieConfig(ENV.USE_SECURE_COOKIES);
  const cookies = req.headers.cookie ? parseCookie(req.headers.cookie) : {};
  return cookies[ssoTeam.name] === teamId;
}

/**
 * Starts a login that an identity provider asked for (a click on its app tile). That is not proof that the person
 * using this browser wants it: any page can send a browser here, and a team's identity provider is whatever its admin
 * configured. So the login only starts straight away if this browser has completed an SSO login for the team before.
 * Otherwise the user confirms it on the login page, which resolves the team from their email domain, and later clicks
 * on the tile log them in directly.
 *
 * Every identity provider initiated entry point starts its login here, so that none can skip the check.
 */
async function startIdentityProviderInitiatedLogin(
  {
    teamId,
    method,
    loginPageUrl,
    beginLogin,
  }: {
    teamId: string;
    method: 'SAML' | 'OIDC';
    /** Where the user confirms the login in a browser that has not logged in to the team before */
    loginPageUrl: string;
    /** Builds the login request and returns the identity provider URL to send the browser to */
    beginLogin: () => Promise<string>;
  },
  req: Request<unknown, unknown, unknown>,
  res: Response,
) {
  if (!hasBrowserLoggedInToTeam(req, teamId)) {
    redirect(res, loginPageUrl);
    return;
  }

  const redirectUrl = await beginLogin();

  createUserActivityFromReq(req, res, {
    action: 'SSO_START',
    method,
    teamId,
    success: true,
  });
  redirect(res, redirectUrl);
}

const startSso = createRoute(routeDefinition.startSso.validators, async ({ body, query, setCookie }, req, res, next) => {
  const { returnUrl } = query;
  const { email, csrfToken } = body;
  try {
    const domain = email.split('@')[1];

    await verifyCSRFFromRequestOrThrow(csrfToken, req.headers.cookie || '');

    const ssoConfig = await discoverSsoConfigByDomain(domain);

    if (!ssoConfig || !ssoConfig.ssoEnabled) {
      throw new InvalidProvider('SSO not configured for this domain');
    }

    const { teamId, ssoProvider } = ssoConfig;

    const cookieConfig = getCookieConfig(ENV.USE_SECURE_COOKIES);

    if (returnUrl) {
      setCookie(cookieConfig.returnUrl.name, returnUrl, cookieConfig.returnUrl.options);
    }

    if (ssoProvider === 'OIDC') {
      const oidcConfiguration = await getOidcConfigurationOrThrow(teamId);

      const redirectUrl = await beginOidcLogin(oidcConfiguration, teamId, setCookie);

      createUserActivityFromReq(req, res, {
        action: 'SSO_START',
        method: ssoProvider,
        email,
        teamId,
        success: true,
      });
      sendJson(res, { redirectUrl });
      return;
    }

    if (ssoProvider === 'SAML') {
      const samlConfiguration = await getSamlConfigurationOrThrow(teamId);

      const redirectUrl = await beginSamlLogin(samlConfiguration, { teamId, origin: 'login-page', returnUrl }, setCookie);

      createUserActivityFromReq(req, res, {
        action: 'SSO_START',
        method: ssoProvider,
        email,
        teamId,
        success: true,
      });
      sendJson(res, { redirectUrl });
      return;
    }
    throw new InvalidProvider('Unsupported SSO provider');
  } catch (ex) {
    getLogger().error({ email, returnUrl, ...getErrorMessageAndStackObj(ex) }, '[AUTH][START_SSO] Error starting SSO');
    createUserActivityFromReqWithError(req, res, ex, {
      action: 'SSO_START',
      email,
      success: false,
    });
    next(ensureAuthError(ex));
  }
});

/**
 * Records that SSO is the method that actually worked on this device, which the login form uses to
 * offer the same login again on the next visit. Only called once the identity provider has
 * authenticated the user - the login page cannot set this itself, because it navigates away before
 * knowing whether the login succeeded.
 *
 * The value shape is a contract with `getLastUsedLoginMethod` in the landing app.
 */
function setLastLoginMethodCookie(setCookie: SetCookie, email: string) {
  const { lastLoginMethod } = getCookieConfig(ENV.USE_SECURE_COOKIES);
  setCookie(lastLoginMethod.name, JSON.stringify({ method: 'sso', email }), lastLoginMethod.options);
}

const handleSamlCallback = createRoute(
  routeDefinition.handleSamlCallback.validators,
  async ({ params, body, setCookie, clearCookie }, req, res, next) => {
    try {
      const { teamId } = params;
      const { SAMLResponse } = body;

      const config = await getSamlConfigurationOrThrow(teamId);

      // Validate SAML response
      const profile = await samlService.validateSamlResponse(SAMLResponse, config, teamId);

      const cookieConfig = getCookieConfig(ENV.USE_SECURE_COOKIES);
      const cookies = req.headers.cookie ? parseCookie(req.headers.cookie) : {};
      const relayState = typeof body.RelayState === 'string' && body.RelayState.length > 0 ? body.RelayState : undefined;
      const pendingRequest = verifySamlRequestCookie(ENV.JETSTREAM_SESSION_SECRET, cookies[cookieConfig.samlRequest.name], teamId);
      const answeredRequestId = samlService.getAnsweredRequestId(profile);

      if (!answeredRequestId) {
        // Nobody asked for this response: it is a click on the identity provider's tile. A response like that can
        // be captured and delivered through any browser, so it never logs anyone in. It is only taken as a request
        // to start a login from here, which the identity provider then answers for whoever is signed in to it.
        await handleIdentityProviderInitiatedSamlResponse({ config, teamId, profile, relayState, pendingRequest }, req, res, {
          setCookie,
          clearCookie,
        });
        return;
      }

      // A response to some other request leaves the pending one alone: with logins started in two tabs, the answer to
      // the older one arrives for a request this browser no longer holds, and the newer one must still be able to finish.
      if (!pendingRequest || !timingSafeStringCompare(pendingRequest.requestId, answeredRequestId)) {
        throw new InvalidSession('SAML response does not answer a login that was started in this browser');
      }

      clearCookie(cookieConfig.samlRequest.name, cookieConfig.samlRequest.options);

      // Extract user info from SAML assertion
      const attributeMapping = config.attributeMapping as any;
      const userInfo = samlService.extractUserInfo(profile, attributeMapping);

      // Handle SSO login (create/update user, add to team, create session)
      const user = await handleSsoLogin('saml', teamId, userInfo, req as any, revokeSessionsNotAllowedAfterTeamJoin);

      // Log success
      createUserActivityFromReq(req, res, {
        action: 'SSO_LOGIN',
        method: 'SAML',
        userId: user.id,
        email: user.email,
        teamId,
        success: true,
      });

      setLastLoginMethodCookie(setCookie, user.email);
      setCookie(cookieConfig.ssoTeam.name, teamId, cookieConfig.ssoTeam.options);

      const { returnUrl: returnUrlCookie, redirectUrl: redirectUrlCookie } = cookieConfig;
      clearOauthCookies(res);
      // SAML RelayState is the authoritative carrier of post-login redirect intent for SAML —
      // cookies with SameSite=Lax (which the returnUrl and redirectUrl cookies use) are dropped
      // by browsers on the IdP's cross-site auto-POST back to our ACS endpoint, so any returnUrl
      // set before the IdP hop is invisible here via cookies. We passed RelayState on the way out
      // (saml.service.ts:getAuthorizationUrl); the IdP echoes it back in the POST body.
      // Cookie fallbacks are retained as defense-in-depth for same-site POSTs / tests.
      const returnUrlCandidate = normalizeRedirectCandidate(relayState || cookies[returnUrlCookie.name] || cookies[redirectUrlCookie.name]);
      if (cookies[redirectUrlCookie.name]) {
        clearCookie(redirectUrlCookie.name, redirectUrlCookie.options);
      }
      const returnUrl = validateRedirectUrl(
        returnUrlCandidate,
        [ENV.JETSTREAM_CLIENT_URL, ENV.JETSTREAM_SERVER_URL],
        ENV.JETSTREAM_CLIENT_URL,
      );

      if (returnUrlCandidate) {
        keepReturnUrlForPendingLoginSteps(req.session, returnUrl, setCookie);
      }

      // Send verification email and redirect to verify page if verification is pending (e.g. MFA)
      if (Array.isArray(req.session.pendingVerification) && req.session.pendingVerification.length > 0) {
        const initialVerification = req.session.pendingVerification[0];
        if (initialVerification.type === 'email') {
          await sendEmailVerification(user.email, initialVerification.token, EMAIL_VERIFICATION_TOKEN_DURATION_HOURS);
        } else if (initialVerification.type === '2fa-email') {
          await sendVerificationCode(user.email, initialVerification.token, TOKEN_DURATION_MINUTES);
        }
        setCsrfCookie(res);
        redirect(res, '/auth/verify');
      } else if (req.session.pendingMfaEnrollment) {
        redirect(res, '/auth/mfa-enroll');
      } else if (req.session.pendingTosAcceptance) {
        setCsrfCookie(res);
        redirect(res, '/auth/accept-terms');
      } else {
        if (req.session.sendNewUserEmailAfterVerify) {
          req.session.sendNewUserEmailAfterVerify = undefined;
          await sendWelcomeEmail(user.email);
        }
        redirect(res, returnUrl);
      }
    } catch (ex) {
      getLogger().error(getErrorMessageAndStackObj(ex), '[AUTH][SAML_CALLBACK] Error processing SAML callback');
      createUserActivityFromReqWithError(req, res, ex, {
        action: 'SSO_LOGIN',
        method: 'SAML',
        teamId: params.teamId,
        success: false,
      });

      req.session.destroy(() => {
        next(ensureAuthError(ex));
      });
    }
  },
);

/**
 * Answers a SAML response nobody asked for by starting the login from here instead, see `handleSamlCallback`.
 */
async function handleIdentityProviderInitiatedSamlResponse(
  {
    config,
    teamId,
    profile,
    relayState,
    pendingRequest,
  }: {
    config: SamlConfiguration;
    teamId: string;
    profile: SamlProfile;
    relayState: string | undefined;
    pendingRequest: PendingSamlRequest | null;
  },
  req: Request<unknown, unknown, unknown>,
  res: Response,
  { setCookie, clearCookie }: { setCookie: SetCookie; clearCookie: ClearCookie },
) {
  const hasRecentTileLoginPending =
    pendingRequest?.origin === 'identity-provider' && Date.now() - pendingRequest.issuedAt < SAML_TILE_LOGIN_IN_FLIGHT_MS;

  if (hasRecentTileLoginPending) {
    // A tile click was answered with a request moments ago, and here is another response that does not name one.
    // Either the identity provider ignored our request, and asking again would send the browser round in circles, or
    // the tile was clicked twice and the first login is still on its way. The pending request is left in place so
    // that the first login can finish.
    getLogger().warn({ teamId }, '[AUTH][SAML_CALLBACK] Identity provider did not answer the request sent for its own login');
    createUserActivityFromReq(req, res, {
      action: 'SSO_LOGIN',
      method: 'SAML',
      teamId,
      success: false,
      errorMessage: 'Identity provider response did not answer the login request',
    });
    redirect(res, getSsoLoginPageUrl({ error: InvalidSession.type }));
    return;
  }

  // This browser is waiting on a login it started on our login page, and got a response that names no request. That
  // is either a tile click after an abandoned login, or an identity provider that does not sign the InResponseTo of
  // its answers, whose logins can then never complete. The two look the same here, so it is logged to make the second
  // one visible, and the login page says that the login did not go through instead of reappearing without a word.
  const leftLoginPageRequestUnanswered = pendingRequest?.origin === 'login-page';
  if (pendingRequest) {
    // Anything else this browser was waiting on for this team was abandoned, and this click replaces it
    const { samlRequest } = getCookieConfig(ENV.USE_SECURE_COOKIES);
    clearCookie(samlRequest.name, samlRequest.options);
  }
  if (leftLoginPageRequestUnanswered) {
    getLogger().warn({ teamId }, '[AUTH][SAML_CALLBACK] Response names no request while a login started on the login page is pending');
  }

  // An identity provider can name the page its tile opens in RelayState. Only one of our own pages is carried over.
  const returnUrl = validateRedirectUrl(normalizeRedirectCandidate(relayState), [ENV.JETSTREAM_CLIENT_URL, ENV.JETSTREAM_SERVER_URL], '');

  await startIdentityProviderInitiatedLogin(
    {
      teamId,
      method: 'SAML',
      // The response is not a login, but it does say who the identity provider thinks is asking, which saves typing
      loginPageUrl: getSsoLoginPageUrl({
        email: getSamlEmailHint(profile, config.attributeMapping),
        returnUrl,
        error: leftLoginPageRequestUnanswered ? InvalidSession.type : undefined,
      }),
      beginLogin: () => beginSamlLogin(config, { teamId, origin: 'identity-provider', returnUrl }, setCookie),
    },
    req,
    res,
  );
}

/**
 * IdP-initiated SAML login without a SAML response: an identity provider tile that is a plain link here (for example
 * an Okta bookmark app) rather than one that posts a response to the ACS URL. Both end up starting the same login.
 */
const initiateSamlLogin = createRoute(routeDefinition.initiateSamlLogin.validators, async ({ params, setCookie }, req, res, next) => {
  try {
    const { teamId } = params;

    const samlConfiguration = await getSamlConfigurationOrThrow(teamId);

    await startIdentityProviderInitiatedLogin(
      {
        teamId,
        method: 'SAML',
        loginPageUrl: getSsoLoginPageUrl(),
        beginLogin: () => beginSamlLogin(samlConfiguration, { teamId, origin: 'identity-provider' }, setCookie),
      },
      req,
      res,
    );
  } catch (ex) {
    getLogger().error(getErrorMessageAndStackObj(ex), '[AUTH][SAML_INITIATE] Error initiating SAML login');
    createUserActivityFromReqWithError(req, res, ex, {
      action: 'SSO_START',
      method: 'SAML',
      teamId: params.teamId,
      success: false,
    });
    next(ensureAuthError(ex));
  }
});

const getSamlMetadata = createRoute(routeDefinition.getSamlMetadata.validators, async ({ params }, req, res, _next) => {
  try {
    const { teamId } = params;

    const team = await getTeamLoginConfigWithSso(teamId);

    if (!team?.loginConfig?.samlConfiguration) {
      res.set('Content-Type', 'application/xml');
      res.send(samlService.generatePlaceholderSamlConfiguration(teamId));
      return;
    }

    const config = team.loginConfig.samlConfiguration;
    const metadata = await samlService.generateServiceProviderMetadata(teamId, config);

    res.set('Content-Type', 'application/xml');
    res.send(metadata);
  } catch (ex) {
    getLogger().error(getErrorMessageAndStackObj(ex), '[AUTH][SAML_METADATA] Error generating SAML metadata');
    res.status(500).send('Error generating SAML metadata');
  }
});

/**
 * IdP-initiated OIDC login: the IdP redirects here, and we kick off a normal SP-initiated flow.
 * This allows users to click the Jetstream tile in their IdP dashboard (e.g. Okta) and get logged in.
 */
const initiateOidcLogin = createRoute(
  routeDefinition.initiateOidcLogin.validators,
  async ({ params, query, setCookie }, req, res, next) => {
    try {
      const { teamId } = params;

      const oidcConfiguration = await getOidcConfigurationOrThrow(teamId);

      await startIdentityProviderInitiatedLogin(
        {
          teamId,
          method: 'OIDC',
          loginPageUrl: getSsoLoginPageUrl({ email: toEmailHint(query.login_hint) }),
          beginLogin: () => beginOidcLogin(oidcConfiguration, teamId, setCookie),
        },
        req,
        res,
      );
    } catch (ex) {
      getLogger().error(getErrorMessageAndStackObj(ex), '[AUTH][OIDC_INITIATE] Error initiating OIDC login');
      createUserActivityFromReqWithError(req, res, ex, {
        action: 'SSO_START',
        method: 'OIDC',
        teamId: params.teamId,
        success: false,
      });
      next(ensureAuthError(ex));
    }
  },
);

const handleOidcCallback = createRoute(
  routeDefinition.handleOidcCallback.validators,
  async ({ params, setCookie, clearCookie }, req, res, next) => {
    try {
      const { teamId } = params;

      const cookieConfig = getCookieConfig(ENV.USE_SECURE_COOKIES);
      const cookies = req.headers.cookie ? parseCookie(req.headers.cookie) : {};

      const rawStateCookie = cookies[cookieConfig.state.name];
      const state = verifyBoundOauthStateCookie(ENV.JETSTREAM_SESSION_SECRET, rawStateCookie, {
        provider: 'oidc',
        teamId,
      });
      const codeVerifier = cookies[cookieConfig.pkceCodeVerifier.name];
      const nonce = cookies[cookieConfig.nonce.name];
      // Fall back to the `redirectUrl` cookie when `returnUrl` is absent — this is what the desktop
      // login middleware (desktop-app.controller.ts) and other pre-login interstitials set, and what
      // the credentials/OAuth callbacks already honor. Without this, desktop SSO users land on /app
      // instead of /desktop-app/auth and have to log in a second time.
      const returnUrlCandidate = normalizeRedirectCandidate(cookies[cookieConfig.returnUrl.name] || cookies[cookieConfig.redirectUrl.name]);
      if (cookies[cookieConfig.redirectUrl.name]) {
        clearCookie(cookieConfig.redirectUrl.name, cookieConfig.redirectUrl.options);
      }
      const returnUrl = validateRedirectUrl(
        returnUrlCandidate,
        [ENV.JETSTREAM_CLIENT_URL, ENV.JETSTREAM_SERVER_URL],
        ENV.JETSTREAM_CLIENT_URL,
      );

      // Clear cookies
      clearOauthCookies(res);

      if (!state || !codeVerifier || !nonce) {
        throw new InvalidSession('Missing or invalid OIDC state');
      }

      const config = await getOidcConfigurationOrThrow(teamId);

      // Build current URL from request
      const currentUrl = new URL(`${ENV.JETSTREAM_SERVER_URL}${req.originalUrl}`);

      // Validate callback and exchange code for tokens
      const { claims, idTokenResult } = await oidcService.validateOidcCallback(config, teamId, currentUrl, state, codeVerifier, nonce);

      // Extract user info from claims
      const attributeMapping = config.attributeMapping as any;
      const userInfo = await oidcService.extractUserInfo(config, claims, idTokenResult.access_token, attributeMapping);

      // Handle SSO login (create/update user, add to team, create session)
      const user = await handleSsoLogin('oidc', teamId, userInfo, req as any, revokeSessionsNotAllowedAfterTeamJoin);

      // Log success
      createUserActivityFromReq(req, res, {
        action: 'SSO_LOGIN',
        method: 'OIDC',
        userId: user.id,
        email: user.email,
        teamId,
        success: true,
      });

      setLastLoginMethodCookie(setCookie, user.email);
      setCookie(cookieConfig.ssoTeam.name, teamId, cookieConfig.ssoTeam.options);

      if (returnUrlCandidate) {
        keepReturnUrlForPendingLoginSteps(req.session, returnUrl, setCookie);
      }

      // Send verification email and redirect to verify page if verification is pending (e.g. MFA)
      if (Array.isArray(req.session.pendingVerification) && req.session.pendingVerification.length > 0) {
        const initialVerification = req.session.pendingVerification[0];
        if (initialVerification.type === 'email') {
          await sendEmailVerification(user.email, initialVerification.token, EMAIL_VERIFICATION_TOKEN_DURATION_HOURS);
        } else if (initialVerification.type === '2fa-email') {
          await sendVerificationCode(user.email, initialVerification.token, TOKEN_DURATION_MINUTES);
        }
        setCsrfCookie(res);
        redirect(res, '/auth/verify');
      } else if (req.session.pendingMfaEnrollment) {
        redirect(res, '/auth/mfa-enroll');
      } else if (req.session.pendingTosAcceptance) {
        setCsrfCookie(res);
        redirect(res, '/auth/accept-terms');
      } else {
        if (req.session.sendNewUserEmailAfterVerify) {
          req.session.sendNewUserEmailAfterVerify = undefined;
          await sendWelcomeEmail(user.email);
        }
        redirect(res, returnUrl);
      }
    } catch (ex) {
      getLogger().error(getErrorMessageAndStackObj(ex), '[AUTH][OIDC_CALLBACK] Error processing OIDC callback');
      createUserActivityFromReqWithError(req, res, ex, {
        action: 'SSO_LOGIN',
        method: 'OIDC',
        teamId: params.teamId,
        success: false,
      });

      req.session.destroy(() => {
        next(ensureAuthError(ex));
      });
    }
  },
);

const acceptTerms = createRoute(routeDefinition.acceptTerms.validators, async ({ body, clearCookie }, req, res, next) => {
  try {
    if (!req.session.user) {
      throw new InvalidSession('Not authenticated');
    }

    if (!req.session.pendingTosAcceptance) {
      throw new InvalidAction('No pending ToS acceptance');
    }

    const { csrfToken, tosVersion } = body;
    await verifyCSRFFromRequestOrThrow(csrfToken, req.headers.cookie || '');

    if (tosVersion !== CURRENT_TOS_VERSION) {
      throw new InvalidParameters('Invalid ToS version');
    }

    await acceptTos(req.session.user.id, tosVersion);
    req.session.user = { ...req.session.user, tosAcceptedVersion: tosVersion };
    req.session.pendingTosAcceptance = undefined;

    createUserActivityFromReq(req, res, {
      action: 'TOS_ACCEPTED',
      success: true,
    });

    // ToS acceptance can be the last gate of a flow that started somewhere other than the web app —
    // the desktop app and web extension both stash their auth-callback URL in the redirectUrl cookie
    // before sending the user here. Honor it (same as the 2FA and MFA-enrollment steps) or they land
    // in the web app and never get their token back.
    const cookieConfig = getCookieConfig(ENV.USE_SECURE_COOKIES);
    const cookies = req.headers.cookie ? parseCookie(req.headers.cookie) : {};
    let redirectUrl = ENV.JETSTREAM_CLIENT_URL;
    const redirectValue = cookies[cookieConfig.redirectUrl.name];
    if (redirectValue) {
      redirectUrl = normalizeRedirectCandidate(redirectValue) ?? redirectUrl;
      clearCookie(cookieConfig.redirectUrl.name, cookieConfig.redirectUrl.options);
    }

    const safeRedirectUrl = validateRedirectUrl(
      redirectUrl,
      [ENV.JETSTREAM_CLIENT_URL, ENV.JETSTREAM_SERVER_URL],
      ENV.JETSTREAM_CLIENT_URL,
    );
    sendJson(res, { error: false, redirect: safeRedirectUrl });
  } catch (ex) {
    next(ensureAuthError(ex));
  }
});
