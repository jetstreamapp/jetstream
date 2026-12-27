import { ENV, getLogger } from '@jetstream/api-config';
import { AuditLogAction, AuditLogResource, createTeamAuditLog } from '@jetstream/audit-logs';
import * as authService from '@jetstream/auth/server';
import { DiscoveredOidcConfig, encryptSecret, isAllowedIdpUrl, oidcService, samlService } from '@jetstream/auth/server';
import { OidcConfigurationRequestSchema, SAML_METADATA_MAX_LENGTH, SamlConfigurationRequestSchema } from '@jetstream/auth/types';
import { BLOCKED_PUBLIC_EMAIL_DOMAINS, HTTP } from '@jetstream/shared/constants';
import { assertDomainResolvesToPublicIp, fetchWithPinnedPublicIp, readCappedResponseBody } from '@jetstream/shared/node-utils';
import { CSV_FORMULA_ESCAPE_REGEX, getErrorMessage, getErrorMessageAndStackObj } from '@jetstream/shared/utils';
import { auditSeatLimitRejection, SeatLimitError, SeatLimitRejectionContext } from '@jetstream/team-seats';
import {
  ACCESS_PROFILE_FULL_ACCESS_ID,
  canTeamRoleAssignAccessProfile,
  canTeamRoleManageRole,
  CreateSalesforceCanvasOrgRequestSchema,
  isDomainVerificationExpired,
  isOwnTeamRoleChange,
  isSameOidcClient,
  SalesforceCanvasInstallationKey,
  TEAM_MEMBER_ROLE_MEMBER,
  TEAM_MEMBER_STATUS_INACTIVE,
  TeamAccessProfileRequestSchema,
  TeamAccessProfileUpdateRequestSchema,
  TeamInvitationRequestSchema,
  TeamInvitationUpdateRequestSchema,
  TeamLoginConfigRequestSchema,
  TeamMemberRole,
  TeamMemberRoleSchema,
  TeamMemberStatusUpdateRequestSchema,
  TeamMemberUpdateRequestSchema,
  TeamSeatChangePreviewRequestSchema,
  TeamSeatUpdateRequestSchema,
  TeamUserFacing,
  TeamVerificationStatusSchema,
  UpdateSalesforceCanvasOrgRequestSchema,
} from '@jetstream/types';
import * as crypto from 'crypto';
import { max } from 'date-fns';
import * as dns from 'dns/promises';
import { unparse } from 'papaparse';
import { z } from 'zod';
import { clearSsoCertificateAnnouncementCache } from '../announcements';
import * as canvasOrgDb from '../db/canvas-entitlement.db';
import * as teamDb from '../db/team.db';
import * as teamSeatsService from '../services/team-seats.service';
import * as teamService from '../services/team.service';
import { Request } from '../types/route.types';
import { NotAllowedError, NotFoundError, toKnownError, UserFacingError } from '../utils/error-handler';
import { sendJson } from '../utils/response.handlers';
import { createRoute, RouteValidator } from '../utils/route.utils';

/**
 * Strip stored SSO secrets before sending a config to the browser.
 * Applied on every endpoint that returns a SAML/OIDC config so the encrypted
 * spPrivateKey / clientSecret blobs never leave the server — internal callers
 * of teamDb.getSsoConfiguration (e.g. the OIDC update-preserve path) read them
 * directly from the DB layer.
 */
export function maskSsoSecrets<
  T extends {
    samlConfiguration?: { spPrivateKey?: string | null } | null;
    oidcConfiguration?: { clientSecret?: string | null } | null;
  },
>(config: T): T {
  const masked = { ...config };
  if (masked.samlConfiguration) {
    masked.samlConfiguration = { ...masked.samlConfiguration, spPrivateKey: null };
  }
  if (masked.oidcConfiguration) {
    masked.oidcConfiguration = { ...masked.oidcConfiguration, clientSecret: null };
  }
  return masked;
}

type SeatBlockAuditContext = Omit<SeatLimitRejectionContext, 'ipAddress' | 'userAgent'>;

function assertCanAssignAccessProfile(runningUserRole: string | undefined, accessProfileId: string | null | undefined) {
  if (!canTeamRoleAssignAccessProfile(runningUserRole, accessProfileId)) {
    throw new NotAllowedError('Only administrators can assign access profiles');
  }
}

function getAccessProfileName(team: Pick<TeamUserFacing, 'accessProfiles'>, accessProfileId: string | null | undefined) {
  if (!accessProfileId) {
    return 'Full access';
  }
  return team.accessProfiles.find(({ id }) => id === accessProfileId)?.name ?? null;
}

/**
 * Runs a membership change, recording an audit entry when it is refused for lack of a seat. The
 * error always propagates; a null context opts out of the audit entry for that attempt.
 */
async function withSeatBlockAudit<T>(
  req: Pick<Request, 'ip' | 'headers'>,
  context: SeatBlockAuditContext | null,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (ex) {
    if (ex instanceof SeatLimitError && context) {
      auditSeatLimitRejection(ex, { ...context, ipAddress: req.ip, userAgent: req.headers['user-agent'] as string });
    }
    throw ex;
  }
}

const DOMAIN_VERIFICATION_FILE_MAX_BYTES = 4 * 1024;
const SAML_METADATA_MAX_REDIRECTS = 5;
const SAML_METADATA_TIMEOUT_MS = 10_000;

/**
 * Read a fetched SAML metadata document as text, giving up once it is larger than any real IdP metadata
 * (SAML_METADATA_MAX_LENGTH bytes) instead of buffering whatever the host sends until the timeout.
 */
export async function readSamlMetadataResponse(response: Response): Promise<string> {
  return readCappedResponseText(response, SAML_METADATA_MAX_LENGTH, 'Failed to fetch metadata URL: the document is too large');
}

/** Reads a response body as text, throwing once it exceeds `maxBytes` rather than buffering whatever the host sends. */
async function readCappedResponseText(response: Response, maxBytes: number, tooLargeMessage: string): Promise<string> {
  return (await readCappedResponseBody(response, maxBytes, tooLargeMessage)).toString('utf8');
}

/**
 * Fetch a SAML metadata URL while defending against SSRF on both the initial hostname and
 * any subsequent redirect target. Legitimate IdPs (Okta regional routing, Azure AD Front
 * Door, CDNs that normalize trailing slashes) rely on 3xx responses, so blanket-rejecting
 * redirects breaks real providers; instead we follow them manually and re-validate each
 * hop's hostname against the public-IP check before issuing the next request.
 */
export async function fetchSamlMetadata(initialUrl: string): Promise<Response> {
  // Total-time budget shared across all hops (intentionally, not per-hop): a per-hop timeout
  // would let a pathological or attacker-controlled IdP stall near the limit at each hop and
  // consume ~MAX_REDIRECTS × TIMEOUT of worker time per request. The shared deadline bounds
  // worst-case wall time regardless of redirect depth.
  const signal = AbortSignal.timeout(SAML_METADATA_TIMEOUT_MS);
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= SAML_METADATA_MAX_REDIRECTS; hop++) {
    if (!isAllowedIdpUrl(currentUrl)) {
      throw new UserFacingError('The metadata URL must use HTTPS.');
    }
    const fetchInit: RequestInit = {
      signal,
      headers: { Accept: 'application/xml, text/xml, */*' },
      redirect: 'manual',
    };
    let response: Response;
    try {
      // In prod, pin to a validated public IP (SSRF defense) via undici's own fetch — see
      // fetchWithPinnedPublicIp. Development permits the local mock IdP.
      response = ENV.ALLOW_LOCAL_SSO_IDP ? await fetch(currentUrl, fetchInit) : await fetchWithPinnedPublicIp(currentUrl, fetchInit);
    } catch (err) {
      // AbortSignal.timeout's thrown error can surface as TimeoutError OR AbortError depending
      // on the Node/undici version — checking signal.aborted is deterministic, and since this
      // signal was created via AbortSignal.timeout() the only reason it fires is the timeout.
      if (signal.aborted || (err instanceof Error && err.name === 'TimeoutError')) {
        throw new Error(
          `Failed to fetch metadata URL: total timeout of ${SAML_METADATA_TIMEOUT_MS / 1000}s exceeded (including redirects)`,
        );
      }
      // fetch reports every connection failure as a TypeError, which says nothing the admin can act on
      if (err instanceof TypeError) {
        getLogger().warn({ err }, 'Failed to fetch SAML metadata URL');
        throw new UserFacingError('Failed to fetch metadata URL: the server could not be reached. Check the URL and try again.');
      }
      throw err;
    }
    if (response.status < 300 || response.status >= 400) {
      return response;
    }
    const location = response.headers.get('location');
    if (!location) {
      throw new Error(`Failed to fetch metadata URL: redirect (HTTP ${response.status}) missing Location header`);
    }
    currentUrl = new URL(location, currentUrl).toString();
  }
  throw new Error(`Failed to fetch metadata URL: exceeded maximum redirect hops (${SAML_METADATA_MAX_REDIRECTS})`);
}

export const routeDefinition = {
  verifyInvitation: {
    controllerFn: () => verifyInvitation,
    responseType: z.object({ success: z.boolean(), inviteVerification: z.object({ email: z.email() }).nullish() }),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
        token: z.uuid(),
      }),
    } satisfies RouteValidator,
  },
  acceptInvitation: {
    controllerFn: () => acceptInvitation,
    responseType: z.object({ success: z.boolean(), redirectUrl: z.url().nullish() }),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
        token: z.uuid(),
      }),
    } satisfies RouteValidator,
  },
  getTeam: {
    controllerFn: () => getTeam,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
    } satisfies RouteValidator,
  },
  updateTeam: {
    controllerFn: () => updateTeam,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
      }),
      body: z.object({
        name: z.string().trim().min(2).max(255),
      }),
    } satisfies RouteValidator,
  },
  getUserSessions: {
    controllerFn: () => getUserSessions,
    responseType: z.object({
      sessions: z.array(
        z.object({
          sid: z.string(),
          userId: z.uuid(),
          ipAddress: z.string().nullable(),
          userAgent: z.string().nullable(),
          createdAt: z.string(),
          lastActivityAt: z.string(),
        }),
      ),
      currentSessionId: z.string(),
    }),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
      }),
      query: z.object({
        limit: z.coerce.number().min(1).max(100).optional(),
        cursorId: z.coerce.string().optional(),
      }),
    } satisfies RouteValidator,
  },
  revokeUserSession: {
    controllerFn: () => revokeUserSession,
    responseType: z.object({ success: z.boolean() }),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
        sessionId: z.string(),
      }),
    } satisfies RouteValidator,
  },
  getUserAuthActivity: {
    controllerFn: () => getUserAuthActivity,
    responseType: z.object({
      records: z.array(
        z.object({
          id: z.number(),
          userId: z.uuid(),
          ipAddress: z.string().nullable(),
          userAgent: z.string().nullable(),
          activity: z.string(),
          createdAt: z.string(),
        }),
      ),
      hasMore: z.boolean(),
      lastKey: z.number().nullable(),
    }),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
      }),
      query: z.object({
        limit: z.coerce.number().min(1).max(100).optional(),
        cursorId: z.coerce.number().optional(),
      }),
    } satisfies RouteValidator,
  },
  updateLoginConfiguration: {
    controllerFn: () => updateLoginConfiguration,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
      }),
      body: TeamLoginConfigRequestSchema,
    } satisfies RouteValidator,
  },
  updateTeamMember: {
    controllerFn: () => updateTeamMember,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
        userId: z.uuid(),
      }),
      body: TeamMemberUpdateRequestSchema,
    } satisfies RouteValidator,
  },
  updateTeamMemberStatusAndRole: {
    controllerFn: () => updateTeamMemberStatusAndRole,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
        userId: z.uuid(),
      }),
      body: TeamMemberStatusUpdateRequestSchema,
    } satisfies RouteValidator,
  },
  previewSeatChange: {
    controllerFn: () => previewSeatChange,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
      }),
      body: TeamSeatChangePreviewRequestSchema,
    } satisfies RouteValidator,
  },
  updateSeats: {
    controllerFn: () => updateSeats,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
      }),
      body: TeamSeatUpdateRequestSchema,
    } satisfies RouteValidator,
  },
  createAccessProfile: {
    controllerFn: () => createAccessProfile,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
      }),
      body: TeamAccessProfileRequestSchema,
    } satisfies RouteValidator,
  },
  updateAccessProfile: {
    controllerFn: () => updateAccessProfile,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
        id: z.uuid(),
      }),
      body: TeamAccessProfileUpdateRequestSchema,
    } satisfies RouteValidator,
  },
  deleteAccessProfile: {
    controllerFn: () => deleteAccessProfile,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
        id: z.uuid(),
      }),
      query: z.object({
        /** Where members and invitations using the profile move to, required when it is in use */
        reassignTo: z.union([z.uuid(), z.literal(ACCESS_PROFILE_FULL_ACCESS_ID)]).optional(),
      }),
    } satisfies RouteValidator,
  },
  getInvitations: {
    controllerFn: () => getInvitations,
    responseType: z.array(z.any()),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
      }),
    } satisfies RouteValidator,
  },
  createInvitation: {
    controllerFn: () => createInvitation,
    responseType: z.array(z.any()),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
      }),
      body: TeamInvitationRequestSchema,
    } satisfies RouteValidator,
  },
  resendInvitation: {
    controllerFn: () => resendInvitation,
    responseType: z.array(z.any()),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
        id: z.uuid(),
      }),
      body: TeamInvitationUpdateRequestSchema,
    } satisfies RouteValidator,
  },
  cancelInvitation: {
    controllerFn: () => cancelInvitation,
    responseType: z.array(z.any()),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
        id: z.uuid(),
      }),
    } satisfies RouteValidator,
  },
  // SSO Configuration
  getSsoConfig: {
    controllerFn: () => getSsoConfig,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      params: z.object({ teamId: z.uuid() }),
    } satisfies RouteValidator,
  },
  parseSamlMetadata: {
    controllerFn: () => parseSamlMetadata,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      params: z.object({ teamId: z.uuid() }),
      body: z
        .object({
          metadataXml: z.string().max(SAML_METADATA_MAX_LENGTH, 'The IdP metadata is too large').optional(),
          metadataUrl: z.url().optional(),
        })
        .refine((data) => data.metadataXml || data.metadataUrl, {
          message: 'Either metadataXml or metadataUrl is required',
        }),
    } satisfies RouteValidator,
  },
  createOrUpdateSamlConfig: {
    controllerFn: () => createOrUpdateSamlConfig,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({ teamId: z.uuid() }),
      body: SamlConfigurationRequestSchema,
    } satisfies RouteValidator,
  },
  createOrUpdateOidcConfig: {
    controllerFn: () => createOrUpdateOidcConfig,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({ teamId: z.uuid() }),
      body: OidcConfigurationRequestSchema,
    } satisfies RouteValidator,
  },
  updateSsoSettings: {
    controllerFn: () => updateSsoSettings,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({ teamId: z.uuid() }),
      body: z.object({
        ssoEnabled: z.boolean(),
        ssoJitProvisioningEnabled: z.boolean(),
        ssoBypassEnabled: z.boolean(),
        ssoBypassEnabledRoles: TeamMemberRoleSchema.array(),
      }),
    } satisfies RouteValidator,
  },
  deleteSamlConfig: {
    controllerFn: () => deleteSamlConfig,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      params: z.object({ teamId: z.uuid() }),
    } satisfies RouteValidator,
  },
  deleteOidcConfig: {
    controllerFn: () => deleteOidcConfig,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      params: z.object({ teamId: z.uuid() }),
    } satisfies RouteValidator,
  },
  getDomainVerifications: {
    controllerFn: () => getDomainVerifications,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
      }),
    } satisfies RouteValidator,
  },
  saveDomainVerification: {
    controllerFn: () => saveDomainVerification,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
      }),
      body: z.object({
        domain: z.string().toLowerCase().regex(z.regexes.domain).min(1).max(255),
      }),
    } satisfies RouteValidator,
  },
  verifyDomain: {
    controllerFn: () => verifyDomain,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
        domainId: z.uuid(),
      }),
    } satisfies RouteValidator,
  },
  deleteDomainVerification: {
    controllerFn: () => deleteDomainVerification,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({
        teamId: z.uuid(),
        domainId: z.uuid(),
      }),
    } satisfies RouteValidator,
  },
  getCanvasOrgs: {
    controllerFn: () => getCanvasOrgs,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({ teamId: z.uuid() }),
    } satisfies RouteValidator,
  },
  createCanvasOrg: {
    controllerFn: () => createCanvasOrg,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({ teamId: z.uuid() }),
      body: CreateSalesforceCanvasOrgRequestSchema,
    } satisfies RouteValidator,
  },
  updateCanvasOrg: {
    controllerFn: () => updateCanvasOrg,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({ teamId: z.uuid(), id: z.uuid() }),
      body: UpdateSalesforceCanvasOrgRequestSchema,
    } satisfies RouteValidator,
  },
  deleteCanvasOrg: {
    controllerFn: () => deleteCanvasOrg,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({ teamId: z.uuid(), id: z.uuid() }),
    } satisfies RouteValidator,
  },
  getCanvasInstallationKey: {
    controllerFn: () => getCanvasInstallationKey,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({ teamId: z.uuid() }),
    } satisfies RouteValidator,
  },
  getTeamAuditLogs: {
    controllerFn: () => getTeamAuditLogs,
    responseType: z.any(),
    validators: {
      hasSourceOrg: false,
      logErrorToBugTracker: true,
      params: z.object({ teamId: z.uuid() }),
      query: z.object({
        limit: z.coerce.number().min(1).max(100).optional(),
        cursorId: z.uuid().optional(),
        startDate: z.coerce.date().optional(),
        // A date without a time includes that whole day (UTC)
        endDate: z.union([z.iso.date().transform((date) => new Date(`${date}T23:59:59.999Z`)), z.coerce.date()]).optional(),
      }),
    } satisfies RouteValidator,
  },
};

const verifyInvitation = createRoute(routeDefinition.verifyInvitation.validators, async ({ user, params }, req, res) => {
  const { teamId, token } = params;

  teamService
    .verifyTeamInvitation({
      teamId,
      token,
      currentSessionProvider: req.session.provider || 'credentials',
      currentSessionEmailMfaVerified: req.session.emailMfaVerified,
      user,
    })
    .then((inviteVerification) => {
      sendJson(res, { success: true, inviteVerification });
    })
    .catch((error) => {
      getLogger().warn({ error: getErrorMessage(error), teamId, userId: user.id }, 'Error verifying team invitation');
      sendJson(res, { success: false });
    });
});

const acceptInvitation = createRoute(routeDefinition.acceptInvitation.validators, async ({ user, params, clearCookie }, req, res) => {
  const { teamId, token } = params;

  const {
    email: inviteeEmail,
    role,
    accessProfileId,
  } = await withSeatBlockAudit(
    req,
    {
      userId: user.id,
      attemptedAction: 'ACCEPT_INVITATION',
      resourceId: user.id,
      targetEmail: user.email,
      targetUserId: user.id,
    },
    () =>
      teamService.acceptTeamInvitation({
        user,
        currentSessionId: req.session.id,
        currentSessionProvider: req.session.provider || 'credentials',
        currentSessionEmailMfaVerified: req.session.emailMfaVerified,
        teamId,
        token,
      }),
  );

  const cookieConfig = authService.getCookieConfig(ENV.USE_SECURE_COOKIES);
  clearCookie(cookieConfig.redirectUrl.name, cookieConfig.redirectUrl.options);

  // ensure session is updated to include the teamMembership
  await authService.refreshSessionUser(req);

  sendJson(res, { success: true, redirectUrl: ENV.JETSTREAM_CLIENT_URL });

  createTeamAuditLog({
    userId: user.id,
    teamId,
    action: AuditLogAction.TEAM_INVITATION_ACCEPTED,
    resource: AuditLogResource.TEAM_MEMBER,
    resourceId: user.id,
    metadata: { inviteeEmail, role, accessProfileId },
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'] as string,
  });
});

const getTeam = createRoute(routeDefinition.getTeam.validators, async ({ user }, _, res) => {
  let team = await teamService.getTeamByUserId({ userId: user.id });
  if (await teamSeatsService.synchronizeMissingSeatCount(team)) {
    team = await teamService.getTeamByUserId({ userId: user.id });
  }
  sendJson(res, team);
});

const updateTeam = createRoute(routeDefinition.updateTeam.validators, async ({ params, body, user }, req, res) => {
  const { teamId } = params;
  // Pre-fetch current name for the audit diff before overwriting it
  const previousTeam = await teamDb.findById({ teamId });
  const team = await teamService.updateTeam({ runningUserId: user.id, teamId, payload: body });
  sendJson(res, team);

  createTeamAuditLog({
    userId: user.id,
    teamId,
    action: AuditLogAction.TEAM_UPDATED,
    resource: AuditLogResource.TEAM,
    resourceId: teamId,
    metadata: { previousName: previousTeam.name, newName: team.name },
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'] as string,
  });
});

const getUserSessions = createRoute(routeDefinition.getUserSessions.validators, async ({ params, query }, req, res) => {
  const { teamId } = params;
  const { limit, cursorId: sid } = query || {};
  const cursor = sid ? { sid } : undefined;
  const sessions = await authService.getTeamUserSessions({ teamId, limit, cursor });
  sendJson(res, { sessions, currentSessionId: req.session.id });
});

const revokeUserSession = createRoute(routeDefinition.revokeUserSession.validators, async ({ params, user }, req, res) => {
  const { teamId, sessionId } = params;
  // Pre-fetch the session's owner before deletion for the audit log
  const targetUserId = await teamDb.getSessionUserId(sessionId);
  await authService.revokeTeamUserSession({ teamId, sessionId });
  sendJson(res, { success: true });

  if (targetUserId) {
    createTeamAuditLog({
      userId: user.id,
      teamId,
      action: AuditLogAction.TEAM_SESSION_REVOKED,
      resource: AuditLogResource.TEAM_MEMBER,
      resourceId: targetUserId,
      metadata: { targetUserId, sessionId },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });
  }
});

const getUserAuthActivity = createRoute(routeDefinition.getUserAuthActivity.validators, async ({ params, query }, _, res) => {
  const { teamId } = params;
  const { limit, cursorId: id } = query || {};
  const cursor = id ? { id } : undefined;
  const authActivity = await authService.getTeamUserActivity({ teamId, limit, cursor });
  sendJson(res, authActivity);
});

const updateLoginConfiguration = createRoute(
  routeDefinition.updateLoginConfiguration.validators,
  async ({ params, body, user }, req, res) => {
    const { teamId } = params;
    const { team, loginConfigId, previousLoginConfig, sessionsRevoked } = await teamService.updateLoginConfiguration({
      runningUserId: user.id,
      teamId,
      loginConfiguration: body,
    });
    sendJson(res, team);

    // Build a diff of only the fields that actually changed
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (previousLoginConfig) {
      if (previousLoginConfig.requireMfa !== body.requireMfa) {
        changes.requireMfa = { from: previousLoginConfig.requireMfa, to: body.requireMfa };
      }
      if (previousLoginConfig.allowIdentityLinking !== body.allowIdentityLinking) {
        changes.allowIdentityLinking = { from: previousLoginConfig.allowIdentityLinking, to: body.allowIdentityLinking };
      }
      if ([...previousLoginConfig.allowedMfaMethods].sort().join(',') !== [...body.allowedMfaMethods].sort().join(',')) {
        changes.allowedMfaMethods = { from: previousLoginConfig.allowedMfaMethods, to: body.allowedMfaMethods };
      }
      if ([...previousLoginConfig.allowedProviders].sort().join(',') !== [...body.allowedProviders].sort().join(',')) {
        changes.allowedProviders = { from: previousLoginConfig.allowedProviders, to: body.allowedProviders };
      }
      if (previousLoginConfig.ssoRequireMfa !== body.ssoRequireMfa) {
        changes.ssoRequireMfa = { from: previousLoginConfig.ssoRequireMfa, to: body.ssoRequireMfa };
      }
    }

    createTeamAuditLog({
      userId: user.id,
      teamId,
      action: AuditLogAction.LOGIN_CONFIG_UPDATED,
      resource: AuditLogResource.TEAM_LOGIN_CONFIG,
      resourceId: loginConfigId,
      metadata: { changes, sessionsRevoked },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });
  },
);

const updateTeamMember = createRoute(routeDefinition.updateTeamMember.validators, async ({ params, body, user }, req, res) => {
  const { teamId, userId } = params;
  const runningUserRole = user.teamMembership?.role || TEAM_MEMBER_ROLE_MEMBER;

  // TODO: we may want to allow a user to change their own role in some cases (E.g. ADMIN->BILLING when there are multiple admins)
  if (isOwnTeamRoleChange({ actorUserId: user.id, targetUserId: userId, currentRole: runningUserRole, requestedRole: body.role })) {
    throw new Error('You cannot change your own role');
  }

  await teamService.canRunningUserUpdateTargetUserOrThrow({ teamId, runningUserRole, userId });

  if (body.role && !canTeamRoleManageRole(runningUserRole, body.role)) {
    throw new NotAllowedError('You are not allowed to assign the specified role');
  }
  assertCanAssignAccessProfile(runningUserRole, body.accessProfileId);

  // Only a role change can be refused for a seat, so a request without one opts out of the audit entry
  const { team, previousMember } = await withSeatBlockAudit(
    req,
    body.role
      ? {
          userId: user.id,
          attemptedAction: 'ROLE_CHANGE',
          resourceId: userId,
          targetUserId: userId,
        }
      : null,
    () => teamService.updateTeamMember({ teamId, userId, data: body, runningUserId: user.id }),
  );
  sendJson(res, team);

  const updatedMember = team.members.find((member) => member.userId === userId);
  if (body.role) {
    createTeamAuditLog({
      userId: user.id,
      teamId,
      action: AuditLogAction.TEAM_MEMBER_ROLE_UPDATED,
      resource: AuditLogResource.TEAM_MEMBER,
      resourceId: userId,
      metadata: {
        targetUserId: userId,
        targetEmail: previousMember.email,
        previousRole: previousMember.role,
        newRole: updatedMember?.role ?? body.role,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });
  }

  if (body.accessProfileId !== undefined && body.accessProfileId !== previousMember.accessProfileId) {
    createTeamAuditLog({
      userId: user.id,
      teamId,
      action: AuditLogAction.TEAM_MEMBER_ACCESS_PROFILE_UPDATED,
      resource: AuditLogResource.TEAM_MEMBER,
      resourceId: userId,
      metadata: {
        targetUserId: userId,
        targetEmail: previousMember.email,
        previousAccessProfileId: previousMember.accessProfileId,
        previousAccessProfileName: getAccessProfileName(team, previousMember.accessProfileId),
        newAccessProfileId: body.accessProfileId,
        newAccessProfileName: getAccessProfileName(team, body.accessProfileId),
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });
  }
});

const createAccessProfile = createRoute(routeDefinition.createAccessProfile.validators, async ({ params, body, user }, req, res) => {
  const { teamId } = params;
  const { team, accessProfile } = await teamService.createAccessProfile({ runningUserId: user.id, teamId, request: body });
  sendJson(res, team);

  createTeamAuditLog({
    userId: user.id,
    teamId,
    action: AuditLogAction.TEAM_ACCESS_PROFILE_CREATED,
    resource: AuditLogResource.TEAM_ACCESS_PROFILE,
    resourceId: accessProfile.id,
    metadata: { name: accessProfile.name, isDefault: accessProfile.isDefault, policy: accessProfile.policy },
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'] as string,
  });
});

const updateAccessProfile = createRoute(routeDefinition.updateAccessProfile.validators, async ({ params, body, user }, req, res) => {
  const { teamId, id } = params;
  const { team, previousAccessProfile, accessProfile } = await teamService.updateAccessProfile({
    runningUserId: user.id,
    teamId,
    id,
    request: body,
  });
  sendJson(res, team);

  createTeamAuditLog({
    userId: user.id,
    teamId,
    action: AuditLogAction.TEAM_ACCESS_PROFILE_UPDATED,
    resource: AuditLogResource.TEAM_ACCESS_PROFILE,
    resourceId: accessProfile.id,
    metadata: {
      name: accessProfile.name,
      previousName: previousAccessProfile.name,
      previousIsDefault: previousAccessProfile.isDefault,
      newIsDefault: accessProfile.isDefault,
      previousPolicy: previousAccessProfile.policy,
      newPolicy: accessProfile.policy,
      memberCount: accessProfile.memberCount,
    },
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'] as string,
  });
});

const deleteAccessProfile = createRoute(routeDefinition.deleteAccessProfile.validators, async ({ params, query, user }, req, res) => {
  const { teamId, id } = params;
  let reassignToAccessProfileId: string | null | undefined = query?.reassignTo;
  if (reassignToAccessProfileId === ACCESS_PROFILE_FULL_ACCESS_ID) {
    reassignToAccessProfileId = null;
  }
  const { team, deletedAccessProfile, reassignedUserIds, reassignedInvitationCount } = await teamService.deleteAccessProfile({
    runningUserId: user.id,
    teamId,
    id,
    reassignToAccessProfileId,
  });
  sendJson(res, team);

  createTeamAuditLog({
    userId: user.id,
    teamId,
    action: AuditLogAction.TEAM_ACCESS_PROFILE_DELETED,
    resource: AuditLogResource.TEAM_ACCESS_PROFILE,
    resourceId: deletedAccessProfile.id,
    metadata: {
      name: deletedAccessProfile.name,
      policy: deletedAccessProfile.policy,
      // Only a profile that was still assigned moves anyone, so an unused profile records no destination
      ...(reassignedUserIds.length || reassignedInvitationCount
        ? {
            reassignedToAccessProfileId: reassignToAccessProfileId ?? null,
            reassignedToAccessProfileName: getAccessProfileName(team, reassignToAccessProfileId),
          }
        : {}),
      reassignedUserIds,
      reassignedInvitationCount,
    },
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'] as string,
  });
});

const updateTeamMemberStatusAndRole = createRoute(
  routeDefinition.updateTeamMemberStatusAndRole.validators,
  async ({ params, body, user }, req, res) => {
    const { teamId, userId } = params;
    const { status, role } = body;
    const runningUserRole = user.teamMembership?.role || TEAM_MEMBER_ROLE_MEMBER;

    // Deactivating yourself revokes all of your own sessions mid-request — a self-lockout footgun.
    // The last-admin invariant in the DB layer additionally prevents a team being left admin-less.
    if (status === TEAM_MEMBER_STATUS_INACTIVE && user.id === userId) {
      throw new NotAllowedError('You cannot deactivate your own membership');
    }

    if (role && !canTeamRoleManageRole(runningUserRole, role)) {
      throw new NotAllowedError('You are not allowed to assign the specified role');
    }

    await teamService.canRunningUserUpdateTargetUserOrThrow({ teamId, runningUserRole, userId });

    // This endpoint carries both reactivations and role changes, and only the member's current status
    // tells them apart, so the audit trail would otherwise label every block a reactivation
    const currentMember = await teamDb.findMemberRoleAndStatus({ teamId, userId });
    const isReactivation = currentMember?.status === TEAM_MEMBER_STATUS_INACTIVE;

    const { team, previousMember, allSessionsRevoked } = await withSeatBlockAudit(
      req,
      {
        userId: user.id,
        attemptedAction: isReactivation ? 'REACTIVATE' : 'ROLE_CHANGE',
        resourceId: userId,
        targetUserId: userId,
      },
      () => teamService.updateTeamMemberStatusAndRole({ teamId, userId, status, role, runningUserId: user.id }),
    );

    const updatedMember = team.members.find((member) => member.userId === userId);
    createTeamAuditLog({
      userId: user.id,
      teamId,
      action: AuditLogAction.TEAM_MEMBER_STATUS_UPDATED,
      resource: AuditLogResource.TEAM_MEMBER,
      resourceId: userId,
      metadata: {
        targetUserId: userId,
        targetEmail: previousMember.email,
        previousStatus: previousMember.status,
        newStatus: updatedMember?.status ?? status,
        previousRole: previousMember.role,
        newRole: updatedMember?.role ?? role ?? previousMember.role,
        allSessionsRevoked,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });

    // The membership change is committed and audited, but a deactivated member who keeps a live session keeps their
    // access until it expires. A plain success would hide that from the admin, so fail loudly - saving again is safe
    // (the status change is a no-op) and retries the revocation.
    if (status === TEAM_MEMBER_STATUS_INACTIVE && !allSessionsRevoked) {
      throw new UserFacingError(
        'The member was deactivated, but their active sessions could not be signed out. Save again to retry, or contact support if this continues.',
      );
    }

    sendJson(res, team);
  },
);

const getInvitations = createRoute(routeDefinition.getInvitations.validators, async ({ params }, _, res) => {
  const { teamId } = params;
  const invitations = await teamService.getTeamInvitations({ teamId });
  sendJson(res, invitations);
});

function assertInvitationEmailSent({ email, emailFailed }: { email: string; emailFailed: boolean }) {
  if (emailFailed) {
    throw new UserFacingError(
      `The invitation for ${email} was saved, but the email could not be sent. Use Resend on the invitation to try again.`,
    );
  }
}

const createInvitation = createRoute(routeDefinition.createInvitation.validators, async ({ user, params, body }, req, res) => {
  const { teamId } = params;

  if (!canTeamRoleManageRole(user.teamMembership?.role, body.role)) {
    throw new NotAllowedError('You are not allowed to assign the specified role');
  }
  assertCanAssignAccessProfile(user.teamMembership?.role, body.accessProfileId);

  const { invitations, createdInvitation, emailFailed } = await withSeatBlockAudit(
    req,
    {
      userId: user.id,
      attemptedAction: 'INVITE',
      targetEmail: body.email,
    },
    () => teamService.createInvitation({ runningUserId: user.id, teamId, request: body }),
  );

  createTeamAuditLog({
    userId: user.id,
    teamId,
    action: AuditLogAction.TEAM_INVITATION_CREATED,
    resource: AuditLogResource.TEAM_INVITATION,
    resourceId: createdInvitation.id,
    metadata: {
      inviteeEmail: createdInvitation.email,
      role: createdInvitation.role,
      accessProfileId: createdInvitation.accessProfileId,
      expiresAt: createdInvitation.expiresAt.toISOString(),
      ...(emailFailed && { emailFailed }),
    },
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'] as string,
  });

  assertInvitationEmailSent({ email: createdInvitation.email, emailFailed });
  sendJson(res, invitations);
});

const resendInvitation = createRoute(routeDefinition.resendInvitation.validators, async ({ params, body, user }, req, res) => {
  const { teamId, id } = params;
  const existingInvitation = await teamDb.findTeamInvitationById({ teamId, id });
  // Prisma types role as plain string (schema is VARCHAR); the DB constraint narrows to the
  // TeamMemberRole enum so the cast is safe and matches how createInvitation already treats body.role.
  const existingRole = existingInvitation.role as TeamMemberRole;
  const invitationRole = body.role || existingRole;
  const runningUserRole = user.teamMembership?.role;

  // Caller must be authorized to (a) act on the invitation's CURRENT role — otherwise e.g. a
  // BILLING caller could silently demote an ADMIN invitation to MEMBER, or just "touch" it
  // (extend expiry, resend email, overwrite the access profile) — and (b) assign the target role.
  if (!canTeamRoleManageRole(runningUserRole, existingRole) || !canTeamRoleManageRole(runningUserRole, invitationRole)) {
    throw new NotAllowedError('You are not allowed to modify an invitation for the specified role');
  }
  assertCanAssignAccessProfile(runningUserRole, body.accessProfileId);

  const { invitations, updatedInvitation, emailFailed } = await withSeatBlockAudit(
    req,
    {
      userId: user.id,
      attemptedAction: 'RESEND_INVITATION',
      resourceId: id,
      targetEmail: existingInvitation.email,
    },
    () =>
      teamService.resendInvitation({
        runningUserId: user.id,
        teamId,
        invitationId: id,
        recipientEmail: existingInvitation.email,
        expectedRole: existingInvitation.role,
        request: body,
      }),
  );

  createTeamAuditLog({
    userId: user.id,
    teamId,
    action: AuditLogAction.TEAM_INVITATION_RESENT,
    resource: AuditLogResource.TEAM_INVITATION,
    resourceId: updatedInvitation.id,
    metadata: {
      inviteeEmail: updatedInvitation.email,
      role: updatedInvitation.role,
      previousAccessProfileId: updatedInvitation.previousAccessProfileId,
      accessProfileId: updatedInvitation.accessProfileId,
      ...(emailFailed && { emailFailed }),
    },
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'] as string,
  });

  assertInvitationEmailSent({ email: updatedInvitation.email, emailFailed });
  sendJson(res, invitations);
});

const cancelInvitation = createRoute(routeDefinition.cancelInvitation.validators, async ({ params, user }, req, res) => {
  const { teamId, id } = params;
  const existingInvitation = await teamDb.findTeamInvitationById({ teamId, id });
  const existingRole = existingInvitation.role as TeamMemberRole;
  // Block billing users from cancelling an admin-scoped invitation (denial-of-workflow vector)
  if (!canTeamRoleManageRole(user.teamMembership?.role, existingRole)) {
    throw new NotAllowedError('You are not allowed to cancel an invitation for the specified role');
  }

  const { invitations } = await teamService.revokeTeamInvitation({
    id,
    teamId,
    runningUserId: user.id,
    expectedRole: existingInvitation.role,
  });
  sendJson(res, invitations);

  createTeamAuditLog({
    userId: user.id,
    teamId,
    action: AuditLogAction.TEAM_INVITATION_CANCELLED,
    resource: AuditLogResource.TEAM_INVITATION,
    resourceId: id,
    metadata: { inviteeEmail: existingInvitation.email, role: existingInvitation.role },
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'] as string,
  });
});

const previewSeatChange = createRoute(routeDefinition.previewSeatChange.validators, async ({ params, body }, _, res) => {
  const preview = await teamSeatsService.previewSeatChange({ teamId: params.teamId, seats: body.seats });
  sendJson(res, preview);
});

const updateSeats = createRoute(routeDefinition.updateSeats.validators, async ({ params, body, user }, req, res) => {
  const { teamId } = params;
  const response = await teamSeatsService.commitSeatChange({
    teamId,
    seats: body.seats,
    expectedCurrentSeats: body.expectedCurrentSeats,
    expectedPendingSeats: body.expectedPendingSeats,
    prorationDate: body.prorationDate,
    runningUserId: user.id,
  });
  sendJson(res, response);

  createTeamAuditLog({
    userId: user.id,
    teamId,
    action: AuditLogAction.TEAM_SEATS_UPDATED,
    resource: AuditLogResource.TEAM_SEATS,
    resourceId: teamId,
    metadata: {
      changeType: response.result.changeType,
      previousSeats: body.expectedCurrentSeats,
      newSeats: response.result.seats,
      effectiveAt: response.result.effectiveAt,
      invoiceId: response.result.invoice?.id ?? null,
    },
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'] as string,
  });
});

/**
 * SSO Configuration Controllers
 */

const getSsoConfig = createRoute(routeDefinition.getSsoConfig.validators, async ({ params }, _, res) => {
  const { teamId } = params;
  const config = await teamDb.getSsoConfiguration(teamId);
  sendJson(res, maskSsoSecrets(config));
});

const parseSamlMetadata = createRoute(routeDefinition.parseSamlMetadata.validators, async ({ body }, _, res, next) => {
  try {
    let xml: string;

    if (body.metadataUrl) {
      const response = await fetchSamlMetadata(body.metadataUrl);

      if (!response.ok) {
        throw new Error(`Failed to fetch metadata URL: HTTP ${response.status}`);
      }

      xml = await readSamlMetadataResponse(response);
    } else {
      // body.metadataXml is guaranteed by the refine validator
      xml = body.metadataXml!;
    }

    const parsed = await samlService.parseIdpMetadata(xml);
    sendJson(res, parsed);
  } catch (ex) {
    getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to parse SAML metadata');
    next(toKnownError(ex));
  }
});

/** Signs out members whose session the new SSO settings no longer allow. The admin who made the change stays signed in. */
async function revokeSessionsAfterSsoChange(teamId: string, runningUserId: string) {
  return teamDb.revokeSessionThatViolateLoginConfiguration({ teamId, skipUserIds: [runningUserId] }).catch((ex) => {
    getLogger().error({ teamId, ...getErrorMessageAndStackObj(ex) }, 'Error revoking sessions that violate updated SSO settings');
    return 0;
  });
}

const createOrUpdateSamlConfig = createRoute(
  routeDefinition.createOrUpdateSamlConfig.validators,
  async ({ params, body, user }, req, res, next) => {
    try {
      const { teamId } = params;
      let configData = body;

      const hasVerifiedDomain = await teamDb.hasVerifiedDomain(teamId);
      if (!hasVerifiedDomain) {
        throw new Error('At least one verified domain is required to configure SSO.');
      }

      // Parse metadata XML if provided
      if (body.idpMetadataXml) {
        const parsed = await samlService.parseIdpMetadata(body.idpMetadataXml);
        configData = {
          ...body,
          idpEntityId: parsed.entityId,
          idpSsoUrl: parsed.ssoUrl,
          idpCertificate: parsed.certificate,
        };
      }

      // Checked after the metadata is applied, since its SSO URL replaces the one in the request
      if (!isAllowedIdpUrl(configData.idpSsoUrl)) {
        throw new UserFacingError('The IdP SSO URL must be an https URL.');
      }

      const {
        isNew,
        previous: previousSamlConfig,
        isActiveSsoProviderChanged,
        result: config,
      } = await teamDb.createOrUpdateSamlConfiguration(teamId, user.id, configData as any);

      // A renewed certificate should clear the expiration banner immediately rather than after the
      // heartbeat cache TTL, otherwise admins keep seeing a warning for something they just fixed.
      clearSsoCertificateAnnouncementCache(teamId);

      const sessionsRevoked = isActiveSsoProviderChanged ? await revokeSessionsAfterSsoChange(teamId, user.id) : 0;
      sendJson(res, maskSsoSecrets(config));

      if (isNew) {
        createTeamAuditLog({
          userId: user.id,
          teamId,
          action: AuditLogAction.SSO_SAML_CONFIG_CREATED,
          resource: AuditLogResource.TEAM_SSO_CONFIG,
          resourceId: config.samlConfiguration?.id,
          metadata: {
            provider: 'SAML',
            idpEntityId: configData.idpEntityId,
            idpSsoUrl: configData.idpSsoUrl,
            certificateAdded: !!configData.idpCertificate,
            signRequests: configData.signRequests,
            attributeMapping: configData.attributeMapping,
            sessionsRevoked,
            // nameIdFormat: configData.nameIdFormat,
            // wantAssertionsSigned: configData.wantAssertionsSigned,
          },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'] as string,
        });
      } else if (previousSamlConfig) {
        const changes: Record<string, unknown> = {};
        // User cannot change these right now - no need to show in audit log diff until we allow changing them
        // In addition, these
        // if (previousSamlConfig.nameIdFormat !== configData.nameIdFormat) {
        //   changes.nameIdFormat = { from: previousSamlConfig.nameIdFormat, to: configData.nameIdFormat };
        // }
        // if (previousSamlConfig.signRequests !== configData.signRequests) {
        //   changes.signRequests = { from: previousSamlConfig.signRequests, to: configData.signRequests };
        // }
        // if (configData.spPrivateKey && configData.spPrivateKey !== previousSamlConfig.spPrivateKey) {
        //   changes.privateKeyUpdated = true;
        // }
        // if (previousSamlConfig.wantAssertionsSigned !== configData.wantAssertionsSigned) {
        //   changes.wantAssertionsSigned = { from: previousSamlConfig.wantAssertionsSigned, to: configData.wantAssertionsSigned };
        // }
        if (previousSamlConfig.idpEntityId !== configData.idpEntityId) {
          changes.idpEntityId = { from: previousSamlConfig.idpEntityId, to: configData.idpEntityId };
        }
        if (previousSamlConfig.idpSsoUrl !== configData.idpSsoUrl) {
          changes.idpSsoUrl = { from: previousSamlConfig.idpSsoUrl, to: configData.idpSsoUrl };
        }
        if (previousSamlConfig.idpCertificate !== configData.idpCertificate) {
          changes.certificateUpdated = true;
        }
        if (JSON.stringify(previousSamlConfig.attributeMapping) !== JSON.stringify(configData.attributeMapping)) {
          changes.attributeMapping = { from: previousSamlConfig.attributeMapping, to: configData.attributeMapping };
        }

        createTeamAuditLog({
          userId: user.id,
          teamId,
          action: AuditLogAction.SSO_SAML_CONFIG_UPDATED,
          resource: AuditLogResource.TEAM_SSO_CONFIG,
          resourceId: previousSamlConfig.id,
          metadata: { provider: 'SAML', configId: previousSamlConfig.id, changes, sessionsRevoked },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'] as string,
        });
      }
    } catch (ex) {
      getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to save SAML configuration');

      next(toKnownError(ex));
    }
  },
);

const createOrUpdateOidcConfig = createRoute(
  routeDefinition.createOrUpdateOidcConfig.validators,
  async ({ params, body, user }, req, res, next) => {
    try {
      const { teamId } = params;

      const hasVerifiedDomain = await teamDb.hasVerifiedDomain(teamId);
      if (!hasVerifiedDomain) {
        throw new UserFacingError('At least one verified domain is required to configure SSO.');
      }

      // Resolve the client secret first (cheap, local) so a request missing it fails fast — before we
      // make an outbound OIDC discovery request to a client-controlled issuer URL.
      const existingConfig = await teamDb.getSsoConfiguration(teamId);
      let encryptedSecret: string | null = null;

      if (body.clientSecret) {
        // Encrypt new client secret
        encryptedSecret = encryptSecret(body.clientSecret);
      } else if (existingConfig.oidcConfiguration?.clientSecret) {
        // The stored secret is masked in the UI, so it must never be re-sent to a different IdP: changing the issuer
        // or client id requires entering the secret again.
        if (!isSameOidcClient(existingConfig.oidcConfiguration, body)) {
          throw new UserFacingError('Client Secret is required when changing the Issuer or Client ID.');
        }
        // The database preserves the current secret under the login configuration lock.
      } else {
        throw new UserFacingError('Client Secret is required');
      }

      // Resolve the IdP endpoints from the issuer's OIDC discovery document instead of trusting client
      // input. Login resolves endpoints via oidcService.discoverOidcConfiguration (a cached lookup, 1h
      // TTL), not the stored columns, so the persisted endpoints are only an informational snapshot —
      // deriving them here keeps them consistent with the issuer and lets an admin configure SSO with
      // just the issuer + client credentials. SSRF protection: resolve + reject private IPs in prod.
      if (!isAllowedIdpUrl(body.issuer)) {
        throw new UserFacingError('The OIDC issuer URL must use HTTPS.');
      }
      if (!ENV.ALLOW_LOCAL_SSO_IDP) {
        await assertDomainResolvesToPublicIp(body.issuer);
      }
      let discovered: DiscoveredOidcConfig;
      try {
        discovered = await oidcService.getDiscoveredConfigForSaving(body.issuer);
      } catch (ex) {
        getLogger().warn({ err: ex, teamId }, 'OIDC discovery failed while saving SSO configuration');
        throw new UserFacingError(
          `We couldn't resolve the OIDC endpoints from that Issuer URL. Confirm the issuer is correct and that it publishes a valid discovery document (with authorization, token, and JWKS endpoints) at ${body.issuer.replace(
            /\/$/,
            '',
          )}/.well-known/openid-configuration.`,
        );
      }

      const {
        isNew,
        previous: previousOidcConfig,
        isActiveSsoProviderChanged,
        result: config,
      } = await teamDb.createOrUpdateOidcConfiguration(teamId, user.id, {
        ...body,
        clientSecret: encryptedSecret,
        // Endpoints are authoritative from discovery, never client input.
        authorizationEndpoint: discovered.authorizationEndpoint,
        tokenEndpoint: discovered.tokenEndpoint,
        userinfoEndpoint: discovered.userinfoEndpoint ?? null,
        jwksUri: discovered.jwksUri,
        endSessionEndpoint: discovered.endSessionEndpoint ?? null,
      });

      const sessionsRevoked = isActiveSsoProviderChanged ? await revokeSessionsAfterSsoChange(teamId, user.id) : 0;
      sendJson(res, maskSsoSecrets(config));

      if (isNew) {
        createTeamAuditLog({
          userId: user.id,
          teamId,
          action: AuditLogAction.SSO_OIDC_CONFIG_CREATED,
          resource: AuditLogResource.TEAM_SSO_CONFIG,
          resourceId: config.oidcConfiguration?.id,
          metadata: {
            provider: 'OIDC',
            issuer: body.issuer,
            clientId: body.clientId,
            scopes: body.scopes,
            attributeMapping: body.attributeMapping,
            sessionsRevoked,
          },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'] as string,
        });
      } else if (previousOidcConfig) {
        const changes: Record<string, unknown> = {};
        if (previousOidcConfig.issuer !== body.issuer) changes.issuer = { from: previousOidcConfig.issuer, to: body.issuer };
        if (previousOidcConfig.clientId !== body.clientId) changes.clientId = { from: previousOidcConfig.clientId, to: body.clientId };
        if (body.clientSecret) changes.clientSecretUpdated = true;
        if (previousOidcConfig.authorizationEndpoint !== discovered.authorizationEndpoint)
          changes.authorizationEndpoint = { from: previousOidcConfig.authorizationEndpoint, to: discovered.authorizationEndpoint };
        if (previousOidcConfig.tokenEndpoint !== discovered.tokenEndpoint)
          changes.tokenEndpoint = { from: previousOidcConfig.tokenEndpoint, to: discovered.tokenEndpoint };
        if (previousOidcConfig.jwksUri !== discovered.jwksUri)
          changes.jwksUri = { from: previousOidcConfig.jwksUri, to: discovered.jwksUri };
        // userinfo/endSession are nullable columns persisted as `?? null`, so normalize before comparing.
        if (previousOidcConfig.userinfoEndpoint !== (discovered.userinfoEndpoint ?? null))
          changes.userinfoEndpoint = { from: previousOidcConfig.userinfoEndpoint, to: discovered.userinfoEndpoint ?? null };
        if (previousOidcConfig.endSessionEndpoint !== (discovered.endSessionEndpoint ?? null))
          changes.endSessionEndpoint = { from: previousOidcConfig.endSessionEndpoint, to: discovered.endSessionEndpoint ?? null };
        if ([...(previousOidcConfig.scopes ?? [])].sort().join(',') !== [...(body.scopes ?? [])].sort().join(','))
          changes.scopes = { from: previousOidcConfig.scopes, to: body.scopes };
        if (JSON.stringify(previousOidcConfig.attributeMapping) !== JSON.stringify(body.attributeMapping))
          changes.attributeMapping = { from: previousOidcConfig.attributeMapping, to: body.attributeMapping };

        createTeamAuditLog({
          userId: user.id,
          teamId,
          action: AuditLogAction.SSO_OIDC_CONFIG_UPDATED,
          resource: AuditLogResource.TEAM_SSO_CONFIG,
          resourceId: previousOidcConfig.id,
          metadata: { provider: 'OIDC', configId: previousOidcConfig.id, changes, sessionsRevoked },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'] as string,
        });
      }
    } catch (ex) {
      getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to save OIDC configuration');

      next(toKnownError(ex));
    }
  },
);

const updateSsoSettings = createRoute(routeDefinition.updateSsoSettings.validators, async ({ params, body, user }, req, res, next) => {
  try {
    const { teamId } = params;
    const { previousSettings, result: config } = await teamDb.updateSsoSettings(teamId, user.id, body);
    // The banner is only shown while SSO is enabled, so toggling it must invalidate the cached lookup
    clearSsoCertificateAnnouncementCache(teamId);
    const sessionsRevoked = await revokeSessionsAfterSsoChange(teamId, user.id);
    sendJson(res, maskSsoSecrets(config));

    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (previousSettings.ssoEnabled !== body.ssoEnabled) changes.ssoEnabled = { from: previousSettings.ssoEnabled, to: body.ssoEnabled };
    if (previousSettings.ssoJitProvisioningEnabled !== body.ssoJitProvisioningEnabled)
      changes.ssoJitProvisioningEnabled = { from: previousSettings.ssoJitProvisioningEnabled, to: body.ssoJitProvisioningEnabled };
    if (previousSettings.ssoBypassEnabled !== body.ssoBypassEnabled)
      changes.ssoBypassEnabled = { from: previousSettings.ssoBypassEnabled, to: body.ssoBypassEnabled };
    if ([...previousSettings.ssoBypassEnabledRoles].sort().join(',') !== [...body.ssoBypassEnabledRoles].sort().join(','))
      changes.ssoBypassEnabledRoles = { from: previousSettings.ssoBypassEnabledRoles, to: body.ssoBypassEnabledRoles };

    createTeamAuditLog({
      userId: user.id,
      teamId,
      action: AuditLogAction.SSO_SETTINGS_UPDATED,
      resource: AuditLogResource.TEAM_LOGIN_CONFIG,
      resourceId: config.id,
      metadata: { changes, sessionsRevoked },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });
  } catch (ex) {
    getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to update SSO settings');
    next(ex);
  }
});

const deleteSamlConfig = createRoute(routeDefinition.deleteSamlConfig.validators, async ({ params, user }, req, res, next) => {
  try {
    const { teamId } = params;
    const { deletedConfig, affectedIdentitiesCount, isActiveSsoProviderChanged } = await teamDb.deleteSamlConfiguration(teamId, user.id);
    const sessionsRevoked = isActiveSsoProviderChanged ? await revokeSessionsAfterSsoChange(teamId, user.id) : 0;
    clearSsoCertificateAnnouncementCache(teamId);
    sendJson(res, { success: true });

    createTeamAuditLog({
      userId: user.id,
      teamId,
      action: AuditLogAction.SSO_SAML_CONFIG_DELETED,
      resource: AuditLogResource.TEAM_SSO_CONFIG,
      resourceId: deletedConfig.id,
      metadata: { provider: 'SAML', idpEntityId: deletedConfig.idpEntityId, affectedIdentitiesCount, sessionsRevoked },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });
  } catch (ex) {
    getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to delete SAML configuration');
    next(ex);
  }
});

const deleteOidcConfig = createRoute(routeDefinition.deleteOidcConfig.validators, async ({ params, user }, req, res, next) => {
  try {
    const { teamId } = params;
    const { deletedConfig, affectedIdentitiesCount, isActiveSsoProviderChanged } = await teamDb.deleteOidcConfiguration(teamId, user.id);
    const sessionsRevoked = isActiveSsoProviderChanged ? await revokeSessionsAfterSsoChange(teamId, user.id) : 0;
    sendJson(res, { success: true });

    createTeamAuditLog({
      userId: user.id,
      teamId,
      action: AuditLogAction.SSO_OIDC_CONFIG_DELETED,
      resource: AuditLogResource.TEAM_SSO_CONFIG,
      resourceId: deletedConfig.id,
      metadata: {
        provider: 'OIDC',
        issuer: deletedConfig.issuer,
        clientId: deletedConfig.clientId,
        affectedIdentitiesCount,
        sessionsRevoked,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });
  } catch (ex) {
    getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to delete OIDC configuration');
    next(ex);
  }
});

const getDomainVerifications = createRoute(routeDefinition.getDomainVerifications.validators, async ({ params }, _req, res, next) => {
  try {
    const { teamId } = params;
    const verifications = await teamDb.getDomainVerifications(teamId);
    sendJson(res, verifications);
  } catch (ex) {
    getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to get domain verifications');
    next(ex);
  }
});

// Every verification code is `jetstream-verification=<hex>`. The prefix lets us recognize a Jetstream
// record whose code doesn't match (stale/mistyped) vs. no record at all, for clearer verification errors.
const VERIFICATION_CODE_PREFIX = 'jetstream-verification=';

const saveDomainVerification = createRoute(
  routeDefinition.saveDomainVerification.validators,
  async ({ params, body, user }, req, res, next) => {
    try {
      const { teamId } = params;
      const { domain } = body;
      if (BLOCKED_PUBLIC_EMAIL_DOMAINS.has(domain)) {
        throw new NotAllowedError('Public email provider domains cannot be claimed for SSO verification');
      }
      const verificationCode = `${VERIFICATION_CODE_PREFIX}${crypto.randomBytes(16).toString('hex')}`;
      const result = await teamDb.saveDomainVerification(teamId, domain, verificationCode, user.id);
      sendJson(res, result);

      // Re-saving a domain this team has already verified returns the VERIFIED row untouched: nothing was added or
      // re-issued, so there is nothing to audit (an "added, PENDING" entry would be false).
      if (result.status !== TeamVerificationStatusSchema.enum.PENDING) {
        return;
      }

      createTeamAuditLog({
        userId: user.id,
        teamId,
        action: AuditLogAction.DOMAIN_VERIFICATION_ADDED,
        resource: AuditLogResource.TEAM_DOMAIN_VERIFICATION,
        resourceId: result.id,
        // verificationCode intentionally excluded — it is a shared secret
        metadata: { domain, status: result.status },
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] as string,
      });
    } catch (ex) {
      getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to save domain verification');
      next(ex);
    }
  },
);

export interface DomainVerificationCheckResult {
  verified: boolean;
  verificationMethod: 'dns' | 'file' | null;
  /**
   * Distinguishes "nothing found" from "found a verification value that didn't match". The latter is
   * almost always a stale or mistyped record that just needs DNS propagation, but a generic failure
   * gives the user no way to tell the two apart — which makes this nearly impossible to self-diagnose.
   * Always `false` when `verified` is true — a stale value alongside a matching one is still a success.
   */
  foundNonMatchingValue: boolean;
}

/**
 * Check whether a domain proves ownership of `verificationCode` via a DNS TXT record
 * (apex or `_jetstream.` subdomain) or a verification file hosted on the apex domain. A `www.` host is deliberately not accepted: it is far easier to
 * take over (dangling CNAME, shared hosting) than the apex, and a verified domain grants SSO login for its email addresses.
 * Exported for tests.
 */
export async function checkDomainVerification(domain: string, verificationCode: string): Promise<DomainVerificationCheckResult> {
  const logger = getLogger();
  let verified = false;
  let verificationMethod: 'dns' | 'file' | null = null;
  let foundNonMatchingValue = false;

  // 1. Check DNS TXT record on the apex domain and the `_jetstream.` subdomain.
  for (const dnsHost of [domain, `_jetstream.${domain}`]) {
    if (verified) break;
    try {
      const txtRecords = (await dns.resolveTxt(dnsHost)).flat();
      if (txtRecords.includes(verificationCode)) {
        verified = true;
        verificationMethod = 'dns';
      } else {
        const otherJetstreamRecords = txtRecords.filter((record) => record.startsWith(VERIFICATION_CODE_PREFIX));
        if (otherJetstreamRecords.length > 0) {
          foundNonMatchingValue = true;
          logger.warn({ domain, dnsHost, found: otherJetstreamRecords }, 'DNS TXT verification record found but value did not match');
        }
      }
    } catch (error) {
      logger.warn({ error: getErrorMessage(error), domain, dnsHost }, 'DNS TXT record lookup failed');
    }
  }

  // 2. Check File (if not verified by DNS). Only the apex host is accepted — never `www.`
  // (weaker proof of ownership) nor the `_jetstream.` subdomain, which holds the TXT record and has no A record or TLS cert.
  // Pin each fetch to a freshly-validated public IP so the address we validate is the address we connect
  // to (defeats DNS-rebinding TOCTOU).
  if (!verified) {
    const fileUrl = `https://${domain}/.well-known/jetstream-verification.txt`;
    try {
      // Pin to a validated public IP (SSRF defense) via undici's own fetch — see fetchWithPinnedPublicIp.
      const response = await fetchWithPinnedPublicIp(fileUrl, {
        signal: AbortSignal.timeout(5000),
        redirect: 'manual',
      });
      if (response.ok) {
        // The code is a short token, so anything past a few KB is not a verification file
        const text = await readCappedResponseText(response, DOMAIN_VERIFICATION_FILE_MAX_BYTES, 'Verification file is too large');
        if (text.trim() === verificationCode) {
          verified = true;
          verificationMethod = 'file';
        } else if (text.trim().startsWith(VERIFICATION_CODE_PREFIX)) {
          foundNonMatchingValue = true;
          logger.warn({ domain, fileUrl }, 'Verification file found but contents did not match');
        }
      }
    } catch (error) {
      logger.warn({ error: getErrorMessage(error), domain, fileUrl }, 'File verification fetch failed');
    }
  }

  // A stale value alongside a matching one is still a success — only report the mismatch on failure.
  return { verified, verificationMethod, foundNonMatchingValue: !verified && foundNonMatchingValue };
}

const verifyDomain = createRoute(routeDefinition.verifyDomain.validators, async ({ params, user }, req, res, next) => {
  try {
    const { teamId, domainId } = params;
    const verification = await teamDb.getDomainVerification(teamId, domainId);
    if (!verification) {
      throw new NotFoundError('Domain verification request not found');
    }
    // The db layer refuses this too; checking first avoids DNS/HTTP lookups for a claim that cannot succeed
    if (isDomainVerificationExpired(verification)) {
      throw new UserFacingError(
        'This domain verification request has expired. Delete it and add the domain again to receive a new verification code.',
      );
    }

    const { verified, verificationMethod, foundNonMatchingValue } = await checkDomainVerification(
      verification.domain,
      verification.verificationCode,
    );

    if (verified) {
      const result = await teamDb.verifyDomainVerification(teamId, domainId, user.id, verification.verificationCode);
      sendJson(res, { success: true, verification: result });

      createTeamAuditLog({
        userId: user.id,
        teamId,
        action: AuditLogAction.DOMAIN_VERIFIED,
        resource: AuditLogResource.TEAM_DOMAIN_VERIFICATION,
        resourceId: domainId,
        metadata: { domain: verification.domain, method: verificationMethod, verifiedAt: result.verifiedAt },
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] as string,
      });
    } else {
      const message = foundNonMatchingValue
        ? 'We found a Jetstream verification value (DNS record or hosted file), but it did not match the expected code. Double check the value and try again — if you recently changed a DNS record, propagation can take up to an hour.'
        : 'Verification failed. We could not find a matching DNS TXT record or file. Double check the record value, and note that DNS changes can take some time to propagate.';
      sendJson(res, { success: false, message });
    }
  } catch (ex) {
    getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to verify domain');
    next(ex);
  }
});

const deleteDomainVerification = createRoute(
  routeDefinition.deleteDomainVerification.validators,
  async ({ params, user }, req, res, next) => {
    try {
      const { teamId, domainId } = params;
      const deletedRecord = await teamDb.deleteDomainVerification(teamId, domainId, user.id);
      sendJson(res, { success: true });

      createTeamAuditLog({
        userId: user.id,
        teamId,
        action: AuditLogAction.DOMAIN_DELETED,
        resource: AuditLogResource.TEAM_DOMAIN_VERIFICATION,
        resourceId: domainId,
        metadata: {
          domain: deletedRecord.domain,
          wasVerified: deletedRecord.status === 'VERIFIED',
          previousStatus: deletedRecord.status,
        },
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] as string,
      });
    } catch (ex) {
      getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to delete domain verification');
      next(ex);
    }
  },
);

const getCanvasOrgs = createRoute(routeDefinition.getCanvasOrgs.validators, async ({ params }, _req, res, next) => {
  try {
    const orgs = await canvasOrgDb.listCanvasOrgsForOwner({ type: 'team', teamId: params.teamId });
    sendJson(res, orgs);
  } catch (ex) {
    getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to get team Canvas orgs');
    next(ex);
  }
});

const getCanvasInstallationKey = createRoute(
  routeDefinition.getCanvasInstallationKey.validators,
  async ({ params, user }, req, res, next) => {
    try {
      const { teamId } = params;
      const entitlements = await teamDb.findEntitlements({ teamId });
      if (!entitlements.salesforceCanvas) {
        throw new NotAllowedError('Your team does not have access to the Canvas app.');
      }
      const installationKey = ENV.SFDX_INSTALLATION_PASSWORD;
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, { installationKey } satisfies SalesforceCanvasInstallationKey);

      if (!installationKey) {
        getLogger().warn({ teamId }, 'Canvas installation key requested but SFDX_INSTALLATION_PASSWORD is not set');
        return;
      }

      createTeamAuditLog({
        userId: user.id,
        teamId,
        action: AuditLogAction.CANVAS_INSTALLATION_KEY_VIEWED,
        resource: AuditLogResource.SALESFORCE_CANVAS_ORG,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] as string,
      });
    } catch (ex) {
      getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to get Canvas installation key');
      next(ex);
    }
  },
);

const createCanvasOrg = createRoute(routeDefinition.createCanvasOrg.validators, async ({ params, body, user }, req, res, next) => {
  try {
    const { teamId } = params;
    const entitlements = await teamDb.findEntitlements({ teamId });
    if (!entitlements.salesforceCanvas) {
      throw new NotAllowedError('Your team does not have access to the Canvas app.');
    }
    const org = await canvasOrgDb.createCanvasOrg({
      owner: { type: 'team', teamId },
      authorizedByUserId: user.id,
      organizationId: body.organizationId,
      myDomainBase: body.myDomainBase,
      orgName: body.orgName,
    });
    sendJson(res, org);

    createTeamAuditLog({
      userId: user.id,
      teamId,
      action: AuditLogAction.CANVAS_ORG_AUTHORIZED,
      resource: AuditLogResource.SALESFORCE_CANVAS_ORG,
      resourceId: org.id,
      metadata: { organizationId: org.organizationId, myDomainBase: org.myDomainBase, orgName: org.orgName },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });
  } catch (ex) {
    getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to create team Canvas org');
    next(ex);
  }
});

const updateCanvasOrg = createRoute(routeDefinition.updateCanvasOrg.validators, async ({ params, body }, _req, res, next) => {
  try {
    const { teamId, id } = params;
    const org = await canvasOrgDb.updateCanvasOrg({ owner: { type: 'team', teamId }, id, data: body });
    sendJson(res, org, 200);
  } catch (ex) {
    getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to update team Canvas org');
    next(ex);
  }
});

const deleteCanvasOrg = createRoute(routeDefinition.deleteCanvasOrg.validators, async ({ params, user }, req, res, next) => {
  try {
    const { teamId, id } = params;
    await canvasOrgDb.deleteCanvasOrg({ owner: { type: 'team', teamId }, id });
    sendJson(res, undefined, 204);

    createTeamAuditLog({
      userId: user.id,
      teamId,
      action: AuditLogAction.CANVAS_ORG_DELETED,
      resource: AuditLogResource.SALESFORCE_CANVAS_ORG,
      resourceId: id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });
  } catch (ex) {
    getLogger().error(getErrorMessageAndStackObj(ex), 'Failed to delete team Canvas org');
    next(ex);
  }
});

/** One year, counting both the first and the last day */
const AUDIT_LOG_EXPORT_MAX_DAYS = 366;

const getTeamAuditLogs = createRoute(routeDefinition.getTeamAuditLogs.validators, async ({ params, query }, req, res) => {
  const { teamId } = params;
  const { limit, cursorId, startDate, endDate } = query || {};
  const cursor = cursorId ? { id: cursorId } : undefined;

  const acceptsCsv = req.headers.accept?.includes('text/csv');

  if (acceptsCsv) {
    // Enforce date range for CSV export — cap at 1 year, default to last 30 days
    const effectiveEndDate = endDate ?? new Date();
    const maxStartDate = new Date(effectiveEndDate);
    maxStartDate.setDate(maxStartDate.getDate() - AUDIT_LOG_EXPORT_MAX_DAYS);
    const defaultStartDate = new Date(effectiveEndDate);
    defaultStartDate.setDate(defaultStartDate.getDate() - 30);
    const effectiveStartDate = startDate ? max([startDate, maxStartDate]) : defaultStartDate;

    const { records, truncated } = await teamService.getTeamAuditLogsForExport({
      teamId,
      startDate: effectiveStartDate,
      endDate: effectiveEndDate,
    });

    const csv = unparse(
      records.map((record) => ({
        date: record.createdAt.toISOString(),
        performedByName: record.user?.name ?? '',
        performedByEmail: record.user?.email ?? '',
        action: record.action,
        resource: record.resource,
        resourceId: record.resourceId ?? '',
        ipAddress: record.ipAddress ?? '',
        metadata: record.metadata ? JSON.stringify(record.metadata) : '',
      })),
      // Member display names (and anything in metadata) are user-chosen, so a cell starting with
      // `=`, `+`, `-` or `@` would otherwise run as a formula when the admin opens the export
      { header: true, escapeFormulae: CSV_FORMULA_ESCAPE_REGEX },
    );

    // Tell the client where the export really starts whenever it covers less than what was asked for
    let exportStart: Date | undefined;
    if (truncated) {
      exportStart = records[records.length - 1].createdAt;
    } else if (startDate && startDate < effectiveStartDate) {
      exportStart = effectiveStartDate;
    }
    if (exportStart) {
      res.setHeader(HTTP.HEADERS.X_AUDIT_LOG_EXPORT_START, exportStart.toISOString());
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="audit-logs-${teamId}.csv"`);
    res.send(csv);
    return;
  }

  const result = await teamService.getTeamAuditLogs({ teamId, limit, cursor, startDate, endDate });
  sendJson(res, {
    ...result,
    records: result.records.map(({ user, ...record }) => ({
      ...record,
      performedBy: user ?? null,
    })),
  });
});
