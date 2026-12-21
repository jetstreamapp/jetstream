import type { Maybe } from '@jetstream/types';

export interface SsoRequirementConfig {
  ssoEnabled: boolean;
  ssoProvider: string;
  ssoBypassEnabled: boolean;
  ssoBypassEnabledRoles: readonly string[];
}

/**
 * Whether someone holding `role` on the team has to sign in with SSO, which is when SSO is turned on and the
 * team does not let that role sign in another way.
 *
 * Shared by sign in, the in-app invitation acceptance and the invite modal so all three agree on who can
 * skip SSO. A missing role is always held to SSO, since there is nothing to check it against.
 */
export function isSsoRequiredForRole(loginConfiguration: SsoRequirementConfig, role: Maybe<string>): boolean {
  if (!loginConfiguration.ssoEnabled || loginConfiguration.ssoProvider === 'NONE') {
    return false;
  }
  if (!role || !loginConfiguration.ssoBypassEnabled) {
    return true;
  }
  return !loginConfiguration.ssoBypassEnabledRoles.includes(role);
}

/**
 * Whether a session signed in with `sessionProvider` is held to SSO to join as `role`: SSO is required for the role and
 * the session is not itself the team's SSO login. Providers are compared case-insensitively since the team stores the
 * SSO provider upper-cased ('SAML' | 'OIDC') and sessions carry it lower-cased.
 */
export function isSsoRequiredForSession(
  loginConfiguration: SsoRequirementConfig,
  role: Maybe<string>,
  sessionProvider: Maybe<string>,
): boolean {
  const activeSsoProvider =
    loginConfiguration.ssoEnabled && loginConfiguration.ssoProvider !== 'NONE' ? loginConfiguration.ssoProvider.toLowerCase() : null;
  return sessionProvider?.toLowerCase() !== activeSsoProvider && isSsoRequiredForRole(loginConfiguration, role);
}

interface SessionLoginConfig extends SsoRequirementConfig {
  allowedProviders: readonly string[];
  allowedMfaMethods: readonly string[];
  requireMfa: boolean;
  ssoRequireMfa: boolean;
}

export function hasAllowedMfaFactor(config: SessionLoginConfig, factors: readonly { type: string; enabled: boolean }[]): boolean {
  return factors.some((factor) => factor.enabled && config.allowedMfaMethods.some((method) => factor.type === `2fa-${method}`));
}

/** Apply the same rules to live token checks and revocations after a team changes its policy. */
export function isSessionAllowedByLoginConfig(
  config: SessionLoginConfig,
  session: { role: string; provider: unknown; emailMfaVerified?: boolean; hasAllowedFactor: boolean },
): boolean {
  // Legacy device tokens with no provider must sign in again to establish which login policy applies.
  if (typeof session.provider !== 'string') {
    return false;
  }
  const provider = session.provider.toLowerCase();
  const isSso = config.ssoEnabled && config.ssoProvider !== 'NONE' && provider === config.ssoProvider.toLowerCase();
  if (!isSso && (!config.allowedProviders.includes(provider) || isSsoRequiredForSession(config, session.role, provider))) {
    return false;
  }
  const requiresMfa = isSso ? config.ssoRequireMfa : config.requireMfa;
  // Mandatory email challenges do not create an AuthFactors row. Merely allowing email
  // cannot qualify a session issued before the team required MFA.
  return !requiresMfa || session.hasAllowedFactor || (session.emailMfaVerified === true && config.allowedMfaMethods.includes('email'));
}
