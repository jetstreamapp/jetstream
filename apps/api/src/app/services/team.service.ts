import { DbCacheProvider, logger } from '@jetstream/api-config';
import * as auditLogLib from '@jetstream/audit-logs';
import * as authDbService from '@jetstream/auth/server';
import { OauthProviderType, SsoProviderType, UserProfileSession } from '@jetstream/auth/types';
import { sendTeamInviteEmail } from '@jetstream/email';
import { getErrorMessage, hasAllowedMfaFactor, isSessionAllowedByLoginConfig, isSsoRequiredForSession } from '@jetstream/shared/utils';
import {
  LoginConfigurationIdentityDisplayNames,
  LoginConfigurationMdaDisplayNames,
  Maybe,
  TEAM_MEMBER_ROLE_ACCESS,
  TEAM_MEMBER_ROLE_MEMBER,
  TEAM_MEMBER_STATUS_ACTIVE,
  TEAM_MEMBER_STATUS_INACTIVE,
  TeamAccessProfile,
  TeamAccessProfileRequest,
  TeamAccessProfileUpdateRequest,
  TeamInvitationRequest,
  TeamInvitationUpdateRequest,
  TeamInviteUserFacing,
  TeamInviteVerificationResponse,
  TeamLoginConfigRequest,
  TeamLoginConfigSchema,
  TeamMemberRole,
  TeamMemberUpdateRequest,
  TeamStatus,
  TeamUserFacing,
} from '@jetstream/types';
import capitalize from 'lodash/capitalize';
import * as teamDbService from '../db/team.db';
import { NotAllowedError, UserFacingError } from '../utils/error-handler';

const SSO_DISPLAY_NAME = 'Single Sign-On (SSO)';

/**
 * Minimum time between two invitation emails from one team to one address. The per-team limiter caps a team's total
 * sends, but without this a single recipient could still be sent that whole budget. The cooldown is tracked per
 * (team, recipient) rather than on the invitation row, so revoking and re-creating an invitation does not reset it.
 *
 * Every invitation update sends the email again, so the cooldown also holds back a role or access profile change made
 * within the window of the last send (the web app only ever sends a plain resend; this affects API callers).
 */
export const TEAM_INVITE_EMAIL_COOLDOWN_MINUTES = 2;

let inviteEmailCooldownCache: DbCacheProvider | undefined;
function getInviteEmailCooldownCache() {
  inviteEmailCooldownCache =
    inviteEmailCooldownCache ?? new DbCacheProvider('team:invite-email-cooldown', TEAM_INVITE_EMAIL_COOLDOWN_MINUTES * 60 * 1000);
  return inviteEmailCooldownCache;
}

/**
 * Runs `saveAndSendInvitation` only when no invitation email went from this team to this address within the cooldown.
 * The claim is atomic (two parallel requests cannot both pass) and is taken before anything is written or sent. It is
 * given back when the invitation could not be saved or sent, so a failure such as "no seat available" does not make
 * the admin wait before trying again.
 */
async function withInviteEmailCooldown<T extends { emailFailed: boolean }>(
  { teamId, email }: { teamId: string; email: string },
  saveAndSendInvitation: () => Promise<T>,
): Promise<T> {
  const cooldownKey = `${teamId.toLowerCase()}:${email.trim().toLowerCase()}`;
  const cooldownCache = getInviteEmailCooldownCache();
  if (!(await cooldownCache.consumeOnceAsync(cooldownKey))) {
    throw new UserFacingError(
      `An invitation was sent to ${email} less than ${TEAM_INVITE_EMAIL_COOLDOWN_MINUTES} minutes ago. Wait a few minutes before sending another one.`,
    );
  }
  try {
    const result = await saveAndSendInvitation();
    if (result.emailFailed) {
      await cooldownCache.removeAsync(cooldownKey);
    }
    return result;
  } catch (ex) {
    await cooldownCache.removeAsync(cooldownKey);
    throw ex;
  }
}

/**
 * The invitation is already saved by the time its email is sent, so a delivery failure is returned rather than thrown:
 * the caller still has a saved invitation to audit before it reports the problem.
 */
async function trySendInvitationEmail({
  teamId,
  invitation,
}: {
  teamId: string;
  invitation: { email: string; token: string; team: { name: string } };
}): Promise<{ emailFailed: boolean }> {
  try {
    await sendTeamInviteEmail({
      emailAddress: invitation.email,
      teamId,
      teamName: invitation.team.name,
      token: invitation.token,
      expiresInDays: teamDbService.TEAM_INVITE_EXPIRES_DAYS,
    });
    return { emailFailed: false };
  } catch {
    // Logged by sendTeamInviteEmail
    return { emailFailed: true };
  }
}

/**
 * Verifies that the running user has permission to update the target user based on role hierarchy.
 * @throws {NotAllowedError} If the running user doesn't have permission to modify the target user
 */
export async function canRunningUserUpdateTargetUserOrThrow({
  teamId,
  runningUserRole,
  userId,
}: {
  teamId: string;
  runningUserRole: TeamMemberRole;
  userId: string;
}): Promise<void> {
  const allowedRoles = (TEAM_MEMBER_ROLE_ACCESS[runningUserRole || TEAM_MEMBER_ROLE_MEMBER] || []) as TeamMemberRole[];
  if (allowedRoles.length === 0) {
    throw new NotAllowedError('Forbidden');
  }

  const canUpdate = await teamDbService.doesUserHaveSpecifiedRoles({ teamId, userId, roles: allowedRoles });
  if (!canUpdate) {
    throw new NotAllowedError('Forbidden');
  }
}

export async function getTeamByUserId({ userId }: { userId: string }): Promise<TeamUserFacing> {
  const team = await teamDbService.findByUserId({ userId });
  return team;
}

export async function createTeam({
  userId,
  userEmail,
  teamName,
  status,
}: {
  userId: string;
  userEmail: string;
  teamName?: string;
  status?: TeamStatus;
}): Promise<TeamUserFacing> {
  teamName = teamName || capitalize(userEmail.split('@')[1].split('.')[0]);

  return await teamDbService.createTeam({
    userId,
    loginConfiguration: TeamLoginConfigSchema.parse({}),
    name: teamName,
    status,
  });
}

export async function updateTeam({
  teamId,
  runningUserId,
  payload,
}: {
  teamId: string;
  runningUserId: string;
  payload: { name: string };
}): Promise<TeamUserFacing> {
  const team = await teamDbService.updateTeam({ runningUserId, teamId, payload });
  return team;
}

export async function updateLoginConfiguration({
  teamId,
  runningUserId,
  loginConfiguration,
}: {
  teamId: string;
  runningUserId: string;
  loginConfiguration: TeamLoginConfigRequest;
}): Promise<{
  team: TeamUserFacing;
  loginConfigId: string;
  previousLoginConfig: Awaited<ReturnType<typeof teamDbService.updateLoginConfiguration>>['previousLoginConfig'];
  sessionsRevoked: number;
}> {
  const result = await teamDbService.updateLoginConfiguration({ runningUserId, teamId, loginConfiguration });

  const isSsoMfaNewlyRequired = loginConfiguration.ssoRequireMfa && !result.previousLoginConfig?.ssoRequireMfa;
  const sessionsRevoked = await teamDbService
    .revokeSessionThatViolateLoginConfiguration({ teamId, skipUserIds: [runningUserId], isSsoMfaNewlyRequired })
    .catch((ex) => {
      logger.error({ teamId, error: getErrorMessage(ex) }, 'Error revoking sessions that violate updated login configuration');
      return 0;
    });

  return { team: result.team, loginConfigId: result.loginConfigId, previousLoginConfig: result.previousLoginConfig, sessionsRevoked };
}

/**
 * SSO can be required for some roles and not others, so a member's current login may not be allowed in their new role.
 * Without this they would keep it until the session expires, because sign in is the only other place the role is checked.
 */
async function revokeSessionsNotAllowedForNewRole({
  teamId,
  userId,
  runningUserId,
  previousRole,
  newRole,
}: {
  teamId: string;
  userId: string;
  runningUserId: string;
  previousRole: string;
  newRole: string;
}) {
  if (previousRole === newRole) {
    return;
  }
  await teamDbService
    .revokeSessionThatViolateLoginConfiguration({ teamId, userIds: [userId], skipUserIds: [runningUserId] })
    .catch((ex) => {
      logger.error({ userId, teamId, error: getErrorMessage(ex) }, 'Error revoking sessions that are not allowed for the new team role');
    });
}

/**
 * Joining a team puts the user under its login policy, so their other sessions and device tokens have to meet it too.
 * A failure is only logged, because the membership has already been saved.
 */
export async function revokeSessionsNotAllowedAfterTeamJoin({
  teamId,
  userId,
  exceptSessionId,
}: {
  teamId: string;
  userId: string;
  exceptSessionId?: string;
}): Promise<void> {
  await teamDbService.revokeSessionThatViolateLoginConfiguration({ teamId, userIds: [userId], exceptSessionId }).catch((ex) => {
    logger.error({ userId, teamId, error: getErrorMessage(ex) }, 'Error revoking sessions that are not allowed after joining the team');
  });
}

export async function updateTeamMember({
  runningUserId,
  teamId,
  userId,
  data,
}: {
  teamId: string;
  runningUserId: string;
  userId: string;
  data: TeamMemberUpdateRequest;
}): Promise<{
  team: TeamUserFacing;
  previousMember: { role: string; accessProfileId: string | null; email: string };
}> {
  const { teamMember, previousMember } = await teamDbService.updateTeamMemberRole({
    teamId,
    userId,
    data,
    runningUserId,
  });

  await authDbService
    .updateUserSessionTeamMembership({
      userId,
      // teamId comes from the function arg — TeamMemberSchema strips non-schema fields, so
      // `teamMember.teamId` is undefined at runtime even though SELECT_TEAM_MEMBER includes it.
      teamMembership: { teamId, role: teamMember.role, status: teamMember.status },
    })
    .catch((ex) => {
      logger.error({ userId, teamId, error: getErrorMessage(ex) }, 'Error updating user sessions after team member role change');
    });
  await revokeSessionsNotAllowedForNewRole({
    teamId,
    userId,
    runningUserId,
    previousRole: previousMember.role,
    newRole: teamMember.role,
  });

  const team = await teamDbService.findByUserId({ userId: runningUserId });

  return { team, previousMember };
}

export async function updateTeamMemberStatusAndRole({
  runningUserId,
  teamId,
  userId,
  status,
  role,
}: {
  teamId: string;
  runningUserId: string;
  userId: string;
  status: typeof TEAM_MEMBER_STATUS_ACTIVE | typeof TEAM_MEMBER_STATUS_INACTIVE;
  role?: Maybe<TeamMemberRole>;
}): Promise<{ team: TeamUserFacing; previousMember: { role: string; status: string; email: string }; allSessionsRevoked: boolean }> {
  const { teamMember, previousMember } = await teamDbService.updateTeamMemberStatusAndRole({
    teamId,
    userId,
    status,
    role,
    runningUserId,
  });

  let allSessionsRevoked = false;
  if (teamMember.status === TEAM_MEMBER_STATUS_INACTIVE) {
    allSessionsRevoked = await authDbService
      .revokeAllUserSessions(userId)
      .then(() => true)
      .catch((ex) => {
        logger.error({ userId, error: getErrorMessage(ex) }, 'Error revoking user sessions after deactivating team member');
        return false;
      });
  } else {
    await authDbService
      .updateUserSessionTeamMembership({
        userId,
        teamMembership: { teamId, role: teamMember.role, status: teamMember.status },
      })
      .catch((ex) => {
        logger.error(
          { userId, teamId, error: getErrorMessage(ex) },
          'Error updating user sessions after team member status or role change',
        );
      });
    await revokeSessionsNotAllowedForNewRole({
      teamId,
      userId,
      runningUserId,
      previousRole: previousMember.role,
      newRole: teamMember.role,
    });
  }

  const team = await teamDbService.findByUserId({ userId: runningUserId });

  return { team, previousMember, allSessionsRevoked };
}

export async function createAccessProfile({
  runningUserId,
  teamId,
  request,
}: {
  runningUserId: string;
  teamId: string;
  request: TeamAccessProfileRequest;
}): Promise<{ team: TeamUserFacing; accessProfile: TeamAccessProfile }> {
  const accessProfile = await teamDbService.createAccessProfile({ runningUserId, teamId, request });
  const team = await teamDbService.findByUserId({ userId: runningUserId });
  return { team, accessProfile };
}

export async function updateAccessProfile({
  runningUserId,
  teamId,
  id,
  request,
}: {
  runningUserId: string;
  teamId: string;
  id: string;
  request: TeamAccessProfileUpdateRequest;
}): Promise<{ team: TeamUserFacing; previousAccessProfile: TeamAccessProfile; accessProfile: TeamAccessProfile }> {
  const { previousAccessProfile, accessProfile } = await teamDbService.updateAccessProfile({ runningUserId, teamId, id, request });
  const team = await teamDbService.findByUserId({ userId: runningUserId });
  return { team, previousAccessProfile, accessProfile };
}

export async function deleteAccessProfile({
  runningUserId,
  teamId,
  id,
  reassignToAccessProfileId,
}: {
  runningUserId: string;
  teamId: string;
  id: string;
  reassignToAccessProfileId?: string | null;
}) {
  const result = await teamDbService.deleteAccessProfile({ runningUserId, teamId, id, reassignToAccessProfileId });
  const team = await teamDbService.findByUserId({ userId: runningUserId });
  return { team, ...result };
}

export async function getTeamInvitations({ teamId }: { teamId: string }) {
  const invitations = await teamDbService.getTeamInvitations({ teamId });
  return invitations;
}

export async function createInvitation({
  runningUserId,
  teamId,
  request,
}: {
  runningUserId: string;
  teamId: string;
  request: TeamInvitationRequest;
}): Promise<{
  invitations: TeamInviteUserFacing[];
  /** The invitation was saved but its email could not be delivered */
  emailFailed: boolean;
  createdInvitation: { id: string; email: string; role: string; accessProfileId: string | null; expiresAt: Date };
}> {
  const { invitation: createdInvitation, emailFailed } = await withInviteEmailCooldown({ teamId, email: request.email }, async () => {
    const invitation = await teamDbService.createTeamInvitation({
      runningUserId,
      teamId,
      request,
    });

    return { invitation, ...(await trySendInvitationEmail({ teamId, invitation })) };
  });

  const invitations = await teamDbService.getTeamInvitations({ teamId });
  return {
    invitations,
    emailFailed,
    createdInvitation: {
      id: createdInvitation.id,
      email: createdInvitation.email,
      role: createdInvitation.role,
      accessProfileId: createdInvitation.accessProfileId,
      expiresAt: createdInvitation.expiresAt,
    },
  };
}

export async function resendInvitation({
  runningUserId,
  teamId,
  invitationId,
  recipientEmail,
  expectedRole,
  request,
}: {
  runningUserId: string;
  teamId: string;
  invitationId: string;
  /** The address on the stored invitation. An update cannot change it, and every update re-sends the email */
  recipientEmail: string;
  expectedRole: string;
  request: TeamInvitationUpdateRequest;
}): Promise<{
  invitations: TeamInviteUserFacing[];
  /** The invitation was saved but its email could not be delivered */
  emailFailed: boolean;
  updatedInvitation: { id: string; email: string; role: string; accessProfileId: string | null; previousAccessProfileId: string | null };
}> {
  const { invitation: updatedInvitation, emailFailed } = await withInviteEmailCooldown({ teamId, email: recipientEmail }, async () => {
    const invitation = await teamDbService.updateTeamInvitation({
      id: invitationId,
      teamId,
      expectedRole,
      request,
      runningUserId,
    });

    return { invitation, ...(await trySendInvitationEmail({ teamId, invitation })) };
  });

  const invitations = await teamDbService.getTeamInvitations({ teamId });
  return {
    invitations,
    emailFailed,
    updatedInvitation: {
      id: updatedInvitation.id,
      email: updatedInvitation.email,
      role: updatedInvitation.role,
      accessProfileId: updatedInvitation.accessProfileId,
      previousAccessProfileId: updatedInvitation.previousAccessProfileId,
    },
  };
}

export async function verifyTeamInvitation({
  user: userProfileSession,
  currentSessionProvider,
  currentSessionEmailMfaVerified,
  teamId,
  token,
}: {
  user: UserProfileSession;
  currentSessionProvider: OauthProviderType | SsoProviderType | 'credentials';
  currentSessionEmailMfaVerified?: boolean;
  teamId: string;
  token: string;
}) {
  const invitation = await teamDbService.verifyTeamInvitation({ teamId, token, user: userProfileSession });
  const { user, team } = invitation;
  const { loginConfig } = team;

  const authFactors = new Set(user.authFactors.map((factor) => factor.type.replace('2fa-', '') as 'otp' | 'email'));
  const providers = new Set(user.identities.map((identity) => identity.provider as OauthProviderType | 'credentials'));

  if (user.hasPasswordSet) {
    providers.add('credentials');
  }

  const allowedProviders = new Set(loginConfig.allowedProviders);

  // When SSO is active, it is always a valid login method ('saml'/'oidc') even though it is not part of allowedProviders
  const activeSsoProvider = loginConfig.ssoEnabled && loginConfig.ssoProvider !== 'NONE' ? loginConfig.ssoProvider.toLowerCase() : null;

  // SSO is never part of allowedProviders, so the provider checks alone would let a password or social session join a
  // team that requires SSO for this role. The only way in is signing in with SSO, which accepts the invitation as part
  // of signing in and applies the team's MFA rules itself.
  const ssoRequired = isSsoRequiredForSession(loginConfig, invitation.role, currentSessionProvider);

  // SSO sessions have their own MFA setting. An SSO session from before the invitation may not have met it, and joining
  // with it would leave the user signed in with a session the team does not allow.
  const ssoSessionRequiresMfa =
    currentSessionProvider === activeSsoProvider &&
    !isSessionAllowedByLoginConfig(loginConfig, {
      role: invitation.role,
      provider: currentSessionProvider,
      emailMfaVerified: currentSessionEmailMfaVerified,
      hasAllowedFactor: hasAllowedMfaFactor(loginConfig, user.authFactors),
    });

  const teamInviteVerification: TeamInviteVerificationResponse = {
    teamName: team.name,
    canEnroll: true,
    session: {
      expireOnAcceptance: false,
      action: 'CURRENT_PROVIDER_INVALID',
      message: null as string | null,
    },
    mfa: {
      isValid: true,
      action: 'NONE',
      message: null as string | null,
      allowedMethods: loginConfig.allowedMfaMethods || [],
    },
    identityProvider: {
      isValid: true,
      action: 'NONE',
      message: null as string | null,
      allowedProviders: loginConfig.allowedProviders || [],
    },
    linkedIdentities: {
      isValid: true,
      action: 'NONE',
      message: null as string | null,
    },
  };

  // Enrolling in MFA cannot get someone past an SSO requirement, so asking them to would only mislead
  const mfaEnrollmentRequired = (loginConfig.requireMfa && !ssoRequired) || ssoSessionRequiresMfa;

  if (mfaEnrollmentRequired && authFactors.size === 0) {
    teamInviteVerification.canEnroll = false;
    teamInviteVerification.mfa.isValid = false;
    teamInviteVerification.mfa.action = 'ENROLL';
    teamInviteVerification.mfa.message = `Before accepting this invitation, you must setup a valid MFA method. This team allows the following MFA methods: ${loginConfig.allowedMfaMethods.map((method) => LoginConfigurationMdaDisplayNames[method]).join(', ')}.`;
  } else if (mfaEnrollmentRequired && loginConfig.allowedMfaMethods.every((method) => !authFactors.has(method))) {
    teamInviteVerification.canEnroll = false;
    teamInviteVerification.mfa.isValid = true;
    teamInviteVerification.mfa.action = 'ENROLL';
    teamInviteVerification.mfa.message = `Before accepting this invitation, you must setup a valid MFA method. This team allows the following MFA methods: ${loginConfig.allowedMfaMethods.map((method) => LoginConfigurationMdaDisplayNames[method]).join(', ')}.`;
  }

  if (!activeSsoProvider && loginConfig.allowedProviders.every((provider) => !providers.has(provider))) {
    teamInviteVerification.canEnroll = false;
    teamInviteVerification.identityProvider.isValid = false;
    teamInviteVerification.identityProvider.action = 'LINK';
    teamInviteVerification.identityProvider.message = `You don't have a valid login method configured, one of the following is required to join this team: ${loginConfig.allowedProviders.map((provider) => LoginConfigurationIdentityDisplayNames[provider]).join(', ')}.`;
  } else if (ssoRequired) {
    // Signing in with SSO only works when the invitee's email domain is one the team has verified
    const emailDomain = user.email.split('@')[1]?.toLowerCase();
    teamInviteVerification.canEnroll = false;
    if (emailDomain && loginConfig.domains.includes(emailDomain)) {
      teamInviteVerification.session.action = 'SSO_REQUIRED';
      teamInviteVerification.session.message = `This team requires single sign-on (SSO). Sign out, then choose "Continue with SSO" on the sign in page to join the team.`;
    } else {
      teamInviteVerification.session.action = 'SSO_UNAVAILABLE';
      teamInviteVerification.session.message = `This team requires single sign-on (SSO), but your email domain is not set up for this team's SSO. Contact a team administrator for help joining.`;
    }
  } else if (
    !loginConfig.allowedProviders.includes(currentSessionProvider as OauthProviderType | 'credentials') &&
    currentSessionProvider !== activeSsoProvider
  ) {
    // SSO is never part of allowedProviders, so include it in the displayed list when active
    // (it may even be the only valid login method, in which case allowedProviders is empty)
    const validLoginMethods = [
      ...loginConfig.allowedProviders.map((provider) => LoginConfigurationIdentityDisplayNames[provider]),
      ...(activeSsoProvider ? [SSO_DISPLAY_NAME] : []),
    ];
    teamInviteVerification.canEnroll = false;
    teamInviteVerification.session.expireOnAcceptance = true;
    teamInviteVerification.session.action = 'CURRENT_PROVIDER_INVALID';
    teamInviteVerification.session.message = `You must be signed in with a different login method to join this team. This team requires one of the following login methods: ${validLoginMethods.join(', ')}.`;
  }

  const disallowedProviders = Array.from(providers).filter((provider) => !allowedProviders.has(provider) && provider !== activeSsoProvider);
  if (disallowedProviders.length > 0) {
    teamInviteVerification.linkedIdentities.isValid = false;
    teamInviteVerification.linkedIdentities.message = `You have linked identities that are not allowed on this team. You do not need to take any action, but after joining, you will no longer be able to login using: ${disallowedProviders.map(getLoginMethodDisplayName).join(', ')}.`;
  }

  return teamInviteVerification;
}

/** A user's identities can include an SSO login from a team they have since left, which has no display name entry */
function getLoginMethodDisplayName(provider: string) {
  return provider in LoginConfigurationIdentityDisplayNames
    ? LoginConfigurationIdentityDisplayNames[provider as keyof typeof LoginConfigurationIdentityDisplayNames]
    : SSO_DISPLAY_NAME;
}

export async function revokeTeamInvitation({
  id,
  teamId,
  runningUserId,
  expectedRole,
}: {
  id: string;
  teamId: string;
  runningUserId: string;
  expectedRole: string;
}): Promise<{ invitations: TeamInviteUserFacing[] }> {
  await teamDbService.revokeTeamInvitation({ id, teamId, runningUserId, expectedRole });
  const invitations = await teamDbService.getTeamInvitations({ teamId });
  return { invitations };
}

export async function acceptTeamInvitation({
  user,
  currentSessionId,
  currentSessionProvider,
  currentSessionEmailMfaVerified,
  teamId,
  token,
}: {
  user: UserProfileSession;
  currentSessionId: string;
  currentSessionProvider: OauthProviderType | SsoProviderType | 'credentials';
  currentSessionEmailMfaVerified?: boolean;
  teamId: string;
  token: string;
}): Promise<{ email: string; role: string; accessProfileId: string | null }> {
  const { canEnroll } = await verifyTeamInvitation({ user, currentSessionProvider, currentSessionEmailMfaVerified, teamId, token });
  if (!canEnroll) {
    throw new UserFacingError('Please review the enrollment requirements and try again.');
  }
  const acceptedInvitation = await teamDbService.acceptTeamInvitation({ teamId, token, user, currentSessionProvider });
  // The current session was checked against the login policy above
  await revokeSessionsNotAllowedAfterTeamJoin({ teamId, userId: user.id, exceptSessionId: currentSessionId });
  return acceptedInvitation;
}

export async function getTeamAuditLogs({
  teamId,
  limit,
  cursor,
  startDate,
  endDate,
}: {
  teamId: string;
  limit?: number;
  cursor?: { id: string };
  startDate?: Date;
  endDate?: Date;
}) {
  return auditLogLib.getTeamAuditLogs({ teamId, limit, cursor, startDate, endDate });
}

export async function getTeamAuditLogsForExport({ teamId, startDate, endDate }: { teamId: string; startDate: Date; endDate: Date }) {
  return auditLogLib.getTeamAuditLogsForExport({ teamId, startDate, endDate });
}
