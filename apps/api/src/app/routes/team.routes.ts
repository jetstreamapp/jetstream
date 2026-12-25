import { createRateLimit, getLogger } from '@jetstream/api-config';
import {
  TEAM_MEMBER_ROLE_ADMIN,
  TEAM_MEMBER_ROLE_BILLING,
  TEAM_MEMBER_ROLE_MEMBER,
  TEAM_MEMBER_STATUS_INACTIVE,
  TeamMemberRole,
  TeamMemberRoleSchema,
} from '@jetstream/types';
import express, { Router } from 'express';
import { routeDefinition as teamController } from '../controllers/team.controller';
import { checkFeatureFlag } from '../db/feature-flags.db';
import { findActiveTeamMembershipForRoles } from '../db/team.db';
import { Request, Response } from '../types/route.types';
import { rateLimitGetKeyGenerator, rateLimitGetMaxRequests } from '../utils/route.utils';
import {
  accountManagementRateLimit,
  checkAuth,
  requireStepUpAuth,
  teamInvitationRateLimit,
  teamMemberChangeRateLimit,
  validateDoubleCSRF,
} from './route.middleware';

/**
 * Route Prefix: /api/teams
 */

const routes: express.Router = Router();

/**
 * Parsing IdP metadata fetches a URL and parses an XML document, both far heavier than a normal request. An admin
 * setting up SSO calls it a handful of times, so the limit only stops repeated calls.
 */
const samlMetadataRateLimit = createRateLimit('team_sso_metadata', {
  windowMs: 1000 * 60 * 1, // 1 minute
  limit: rateLimitGetMaxRequests(20),
  keyGenerator: rateLimitGetKeyGenerator(),
});

function validateTeamRoleMiddlewareFn(roles: TeamMemberRole[]) {
  return async (req: Request, res: Response, next: express.NextFunction) => {
    if (!req.session.user) {
      getLogger().warn({ path: req.path, method: req.method }, 'Unauthorized access to team route without session user');
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (!req.params.teamId) {
      getLogger().warn({ path: req.path, method: req.method, userId: req.session.user.id }, 'Missing teamId in team route');
      return res.status(400).json({ error: 'Team ID is required' });
    }
    if (!TeamMemberRoleSchema.array().safeParse(roles).success) {
      getLogger().error(
        { path: req.path, method: req.method, userId: req.session.user.id },
        `Invalid roles provided to validateTeamRoleMiddlewareFn: ${roles}`,
      );
      return res.status(400).json({ error: 'Invalid request' });
    }
    const teamMembership = await findActiveTeamMembershipForRoles({ teamId: req.params.teamId, userId: req.session.user.id, roles });
    if (!teamMembership) {
      getLogger().warn(
        { path: req.path, method: req.method, userId: req.session.user.id, teamId: req.params.teamId },
        'User does not have required team role for this route',
      );
      return res.status(403).json({ error: 'Unauthorized' });
    }

    // Only write when something changed. Sessions are stored as jsonb, which reorders keys, so assigning an identical
    // membership still changes express-session's hash and saves the whole session as it was loaded at the start of this
    // request. That save can land after a concurrent request's own save (a step-up grant, for one) and silently undo it.
    const currentMembership = req.session.user.teamMembership;
    if (
      currentMembership?.teamId !== teamMembership.teamId ||
      currentMembership?.role !== teamMembership.role ||
      currentMembership?.status !== teamMembership.status
    ) {
      // findActiveTeamMembershipForRoles returns Prisma's raw row (role/status as plain string);
      // the DB is constrained to the enum values so the cast is safe.
      req.session.user.teamMembership = teamMembership as typeof req.session.user.teamMembership;
    }

    next();
  };
}

/** For the member routes, which need step-up only when the request would change the member's role */
function isRequestWithoutRoleChange({ body }: express.Request) {
  return !body?.role;
}

/**
 * For the member status route. Reactivating a member brings them back with the role they had, which may be admin,
 * so it needs step-up just as a role change does. Deactivating a member as they are takes access away and does not.
 */
function isRequestWithoutRoleChangeOrReactivation(req: express.Request) {
  return isRequestWithoutRoleChange(req) && req.body?.status === TEAM_MEMBER_STATUS_INACTIVE;
}

/**
 * For the invitation routes, which need step-up only when the invitation would carry more than the plain member
 * role. An omitted role is not privileged: a new invitation defaults to MEMBER (TeamInvitationRequestSchema) and
 * an update keeps the role the invitation already has. Anything else present, valid or not, asks for step-up.
 */
function isRequestWithoutPrivilegedRole({ body }: express.Request) {
  return !body?.role || body.role === TEAM_MEMBER_ROLE_MEMBER;
}

routes.use(checkAuth);
routes.use(validateDoubleCSRF);

routes.get('/:teamId/invitations/:token/verify', teamController.verifyInvitation.controllerFn());
routes.post('/:teamId/invitations/:token/accept', teamController.acceptInvitation.controllerFn());

/**
 * ADMIN ONLY ROUTES
 */

routes.get(
  '/:teamId',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamController.getTeam.controllerFn(),
);

routes.put(
  '/:teamId',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamController.updateTeam.controllerFn(),
);

routes.get(
  '/:teamId/sessions',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamController.getUserSessions.controllerFn(),
);
routes.delete(
  '/:teamId/sessions/:sessionId',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  teamController.revokeUserSession.controllerFn(),
);
routes.get(
  '/:teamId/auth-activity',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamController.getUserAuthActivity.controllerFn(),
);
// Step-up because loosening the team's MFA requirements or allowed providers weakens every member's
// account, so an admin's stolen session must not be enough on its own.
routes.post(
  '/:teamId/login-configuration',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  accountManagementRateLimit,
  requireStepUpAuth(),
  teamController.updateLoginConfiguration.controllerFn(),
);
// Step-up for role changes only: promoting an account to admin hands over the team. Both routes also carry
// routine changes (an access profile, deactivating or reactivating a member as they were), which send no role.
// The controllers apply a role exactly when it is truthy, so that is the condition here too.
routes.put(
  '/:teamId/members/:userId',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamMemberChangeRateLimit,
  requireStepUpAuth({ unless: isRequestWithoutRoleChange }),
  teamController.updateTeamMember.controllerFn(),
);
routes.put(
  '/:teamId/members/:userId/status',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamMemberChangeRateLimit,
  requireStepUpAuth({ unless: isRequestWithoutRoleChangeOrReactivation }),
  teamController.updateTeamMemberStatusAndRole.controllerFn(),
);

/**
 * Creating a profile is the only way a team starts being limited, so it is the rollout gate. Editing and deleting stay
 * available when the flag is turned off, so a team that already has profiles can still manage or remove them.
 */
async function requireAccessProfilesEnabled(req: Request, res: Response, next: express.NextFunction) {
  try {
    const userId = req.session.user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (!(await checkFeatureFlag({ userId, key: 'team-access-profiles' }))) {
      return res.status(403).json({ error: 'Access profiles are not available for your team yet' });
    }
    next();
  } catch (ex) {
    next(ex);
  }
}

// Access profiles: which tools and operations members see, and which surfaces they may sign in to
routes.post(
  '/:teamId/access-profiles',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  requireAccessProfilesEnabled,
  teamController.createAccessProfile.controllerFn(),
);
routes.put(
  '/:teamId/access-profiles/:id',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  teamController.updateAccessProfile.controllerFn(),
);
routes.delete(
  '/:teamId/access-profiles/:id',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  teamController.deleteAccessProfile.controllerFn(),
);

// Purchased seats (BILLING is included so finance can act on money without an admin)
routes.post(
  '/:teamId/seats/preview',
  accountManagementRateLimit,
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamController.previewSeatChange.controllerFn(),
);
routes.put(
  '/:teamId/seats',
  accountManagementRateLimit,
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamController.updateSeats.controllerFn(),
);

routes.get(
  '/:teamId/invitations',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamController.getInvitations.controllerFn(),
);
// Step-up when the invitation grants ADMIN or BILLING: inviting an address you control as an admin is the same
// takeover as promoting a member, which is guarded above. Inviting plain members, and resending an invitation
// as it is, stay prompt-free.
routes.post(
  '/:teamId/invitations',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamInvitationRateLimit,
  requireStepUpAuth({ unless: isRequestWithoutPrivilegedRole }),
  teamController.createInvitation.controllerFn(),
);
routes.put(
  '/:teamId/invitations/:id',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamInvitationRateLimit,
  requireStepUpAuth({ unless: isRequestWithoutPrivilegedRole }),
  teamController.resendInvitation.controllerFn(),
);
routes.delete(
  '/:teamId/invitations/:id',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamController.cancelInvitation.controllerFn(),
);

/**
 * SSO Configuration Routes (ADMIN only)
 *
 * Every write below is behind step-up: pointing the team's SSO at another identity provider, switching SSO or
 * its bypass on and off, or claiming a domain decides who can sign in as the team's members, so an admin's
 * stolen session must not be enough on its own.
 */

// Get current SSO configuration
routes.get(
  '/:teamId/sso/config',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamController.getSsoConfig.controllerFn(),
);

// SAML Configuration
routes.post(
  '/:teamId/sso/saml/parse-metadata',
  samlMetadataRateLimit,
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  teamController.parseSamlMetadata.controllerFn(),
);

routes.post(
  '/:teamId/sso/saml/config',
  accountManagementRateLimit,
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  requireStepUpAuth(),
  teamController.createOrUpdateSamlConfig.controllerFn(),
);

routes.delete(
  '/:teamId/sso/saml/config',
  accountManagementRateLimit,
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  requireStepUpAuth(),
  teamController.deleteSamlConfig.controllerFn(),
);

// OIDC Configuration
routes.post(
  '/:teamId/sso/oidc/config',
  // Saving makes a discovery request to the issuer the admin entered
  accountManagementRateLimit,
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  requireStepUpAuth(),
  teamController.createOrUpdateOidcConfig.controllerFn(),
);

routes.delete(
  '/:teamId/sso/oidc/config',
  accountManagementRateLimit,
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  requireStepUpAuth(),
  teamController.deleteOidcConfig.controllerFn(),
);

// SSO Settings
routes.put(
  '/:teamId/sso/settings',
  accountManagementRateLimit,
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  requireStepUpAuth(),
  teamController.updateSsoSettings.controllerFn(),
);

// Domain Verification
routes.get(
  '/:teamId/domain-verification',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamController.getDomainVerifications.controllerFn(),
);

routes.post(
  '/:teamId/domain-verification',
  accountManagementRateLimit,
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  requireStepUpAuth(),
  teamController.saveDomainVerification.controllerFn(),
);

routes.post(
  '/:teamId/domain-verification/:domainId/verify',
  accountManagementRateLimit,
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  requireStepUpAuth(),
  teamController.verifyDomain.controllerFn(),
);

routes.delete(
  '/:teamId/domain-verification/:domainId',
  accountManagementRateLimit,
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  requireStepUpAuth(),
  teamController.deleteDomainVerification.controllerFn(),
);

// Salesforce Canvas authorized orgs
routes.get(
  '/:teamId/canvas-orgs',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]),
  teamController.getCanvasOrgs.controllerFn(),
);

routes.post('/:teamId/canvas-orgs', validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]), teamController.createCanvasOrg.controllerFn());

routes.get(
  '/:teamId/canvas-installation-key',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  teamController.getCanvasInstallationKey.controllerFn(),
);

routes.patch(
  '/:teamId/canvas-orgs/:id',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  teamController.updateCanvasOrg.controllerFn(),
);

routes.delete(
  '/:teamId/canvas-orgs/:id',
  validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]),
  teamController.deleteCanvasOrg.controllerFn(),
);

// Audit Logs (ADMIN only)
routes.get('/:teamId/audit-logs', validateTeamRoleMiddlewareFn([TEAM_MEMBER_ROLE_ADMIN]), teamController.getTeamAuditLogs.controllerFn());

export default routes;
