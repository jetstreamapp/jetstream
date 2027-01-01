import { ENV, isSalesforceEcaEnabled, logger } from '@jetstream/api-config';
import { getDefaultAppState, getErrorMessageAndStackObj } from '@jetstream/shared/utils';
import { AppInfo, getAccessProfileFingerprint } from '@jetstream/types';
import express, { Router } from 'express';
import { getAnnouncements } from '../announcements';
import { routeDefinition as canvasOrgController } from '../controllers/canvas-org.controller';
import { routeDefinition as dataSyncController } from '../controllers/data-sync.controller';
import { routeDefinition as emailChangeController } from '../controllers/email-change.controller';
import { routeDefinition as orgGroupController } from '../controllers/org-groups.controller';
import { routeDefinition as orgsController } from '../controllers/orgs.controller';
import { routeDefinition as salesforceApiReqController } from '../controllers/salesforce-api-requests.controller';
import { routeDefinition as bulkApiController } from '../controllers/sf-bulk-api.controller';
import { routeDefinition as bulkQuery20ApiController } from '../controllers/sf-bulk-query-20-api.controller';
import { routeDefinition as metadataToolingController } from '../controllers/sf-metadata-tooling.controller';
import { routeDefinition as miscController } from '../controllers/sf-misc.controller';
import { routeDefinition as queryController } from '../controllers/sf-query.controller';
import { routeDefinition as recordController } from '../controllers/sf-record.controller';
import { routeDefinition as scratchOrgController } from '../controllers/sf-scratch-org.controller';
import { routeDefinition as stepUpAuthController } from '../controllers/step-up-auth.controller';
import { routeDefinition as testController } from '../controllers/test.controller';
import * as userFeedbackController from '../controllers/user-feedback.controller';
import { routeDefinition as userController } from '../controllers/user.controller';
import { findActiveTeamAccessProfile } from '../db/user.db';
import type { Response } from '../types/route.types';
import { deferredResponseMiddleware as dfr } from '../utils/deferred-response.middleware';
import { sendJson } from '../utils/response.handlers';
import {
  accountManagementRateLimit,
  addOrgsToLocal,
  addOrgsToLocalFromHeaderOrQuery,
  basicAuthMiddleware,
  checkAuth,
  dataSyncRateLimit,
  emailChangeRequestRateLimit,
  emailChangeTokenRateLimit,
  ensureTargetOrgExists,
  feedbackRateLimit,
  feedbackUploadMiddleware,
  getOrIssueDoubleCSRFToken,
  logCrossSiteRequest,
  requireStepUpAuth,
  sessionPasswordResetEmailRateLimit,
  stepUpChallengeRateLimit,
  stepUpVerifyRateLimit,
  validateDoubleCSRF,
  verifyEntitlement,
  verifyWebAppAllowed,
} from './route.middleware';

const routes: express.Router = Router();

routes.use(checkAuth);
routes.use(logCrossSiteRequest);
routes.use(validateDoubleCSRF);
routes.use(addOrgsToLocal);

/**
 * Best-effort, like the announcements: a database failure looking up the fingerprint must not take down the
 * heartbeat. Without one the client skips its access profile check until the next heartbeat.
 */
async function findAccessProfileFingerprintSafe(userId: string): Promise<string | undefined> {
  try {
    return getAccessProfileFingerprint(await findActiveTeamAccessProfile({ userId }));
  } catch (ex) {
    logger.error({ userId, ...getErrorMessageAndStackObj(ex) }, 'Failed to get the access profile fingerprint for the heartbeat');
    return undefined;
  }
}

// The CSRF cookie is HttpOnly, so the web app reads the token it must echo back from here. Same-origin only:
// /api sends no CORS headers outside of local development.
routes.get('/csrf-token', (req: express.Request, res: Response) => {
  sendJson(res, { csrfToken: getOrIssueDoubleCSRFToken(req, res) });
});

// used to make sure the user is authenticated and can communicate with the server
routes.get('/heartbeat', async (req: express.Request, res: express.Response) => {
  const result: AppInfo = {
    version: ENV.VERSION || 'unknown',
    announcements: await getAnnouncements(req.session.user),
    accessProfileFingerprint: req.session.user ? await findAccessProfileFingerprintSafe(req.session.user.id) : undefined,
    appInfo: getDefaultAppState({
      serverUrl: ENV.JETSTREAM_SERVER_URL,
      environment: ENV.ENVIRONMENT,
      stage: ENV.STAGE,
      defaultApiVersion: `v${ENV.SFDC_API_VERSION}`,
      sfdcCallbackUrl: ENV.SFDC_CALLBACK_URL,
      sfdcEcaEnabled: isSalesforceEcaEnabled(),
      google_appId: ENV.GOOGLE_APP_ID || 'unset',
      google_apiKey: ENV.GOOGLE_API_KEY || 'unset',
      google_clientId: ENV.GOOGLE_CLIENT_ID || 'unset',
    }),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sendJson(res as any, result);
});

/**
 * ************************************
 * userController Routes
 * ************************************
 */
routes.get('/me', userController.getUserProfile.controllerFn());
// Step-up (requireStepUpAuth) guards every route below that would let someone holding only a stolen or
// unattended session turn it into lasting control of the account: deleting it, setting or removing the
// password, and changing two-factor methods. One verification covers all of them until it expires.
routes.delete('/me', accountManagementRateLimit, requireStepUpAuth(), userController.deleteAccount.controllerFn());
routes.get('/me/profile', userController.getFullUserProfile.controllerFn());
routes.post('/me/profile', userController.updateProfile.controllerFn());
routes.delete('/me/profile/identity', accountManagementRateLimit, requireStepUpAuth(), userController.unlinkIdentity.controllerFn());
routes.get('/me/profile/sessions', userController.getSessions.controllerFn());
routes.delete('/me/profile/sessions/:sessionId', userController.revokeSession.controllerFn());
routes.delete('/me/profile/sessions', userController.revokeAllSessions.controllerFn());
/**
 * Password Management Routes
 */
routes.post('/me/profile/password/init', accountManagementRateLimit, requireStepUpAuth(), userController.initPassword.controllerFn());
// The reset email only ever goes to the account's own address, so it needs no step-up
routes.post('/me/profile/password/reset', sessionPasswordResetEmailRateLimit, userController.initResetPassword.controllerFn());
routes.delete('/me/profile/password', accountManagementRateLimit, requireStepUpAuth(), userController.deletePassword.controllerFn());
/**
 * Step-up (re)authentication Routes - proving identity again before a sensitive account change
 */
routes.get('/me/profile/step-up/methods', accountManagementRateLimit, stepUpAuthController.getStepUpMethods.controllerFn());
routes.post('/me/profile/step-up/challenge', stepUpChallengeRateLimit, stepUpAuthController.initStepUpChallenge.controllerFn());
routes.post('/me/profile/step-up/verify', stepUpVerifyRateLimit, stepUpAuthController.verifyStepUp.controllerFn());
routes.post('/me/profile/step-up/check', accountManagementRateLimit, requireStepUpAuth(), stepUpAuthController.checkStepUp.controllerFn());
/**
 * Email Address Change Routes
 */
routes.get('/me/profile/email-change', accountManagementRateLimit, emailChangeController.getEmailChange.controllerFn());
// Step-up runs BEFORE the mailbox-bombing limiter, which is keyed on the target address. The client
// posts once without a grant to discover that step-up is required, so counting that 403 would
// spend two of the three hourly sends on a single successful change - and would let any authenticated
// account exhaust the limit for someone else's address without re-authenticating at all. The per-user
// accountManagementRateLimit leads so the un-granted preflight is still bounded by something.
routes.post(
  '/me/profile/email-change',
  accountManagementRateLimit,
  requireStepUpAuth(),
  emailChangeRequestRateLimit,
  emailChangeController.requestEmailChange.controllerFn(),
);
routes.post(
  '/me/profile/email-change/confirm',
  emailChangeTokenRateLimit,
  emailChangeController.confirmEmailChangeAuthenticated.controllerFn(),
);
routes.delete('/me/profile/email-change', accountManagementRateLimit, emailChangeController.cancelEmailChange.controllerFn());
/**
 * 2FA Routes
 */
routes.get('/me/profile/login-configuration', userController.getUserLoginConfiguration.controllerFn());
// Identity is verified when the enrollment STARTS, not when the code is saved. The save is bound to the
// secret minted here and held on the session (TOTP_ENROLLMENT_TTL_MINUTES), so nobody can save an
// authenticator without having passed step-up recently - and the code the user types is checked right
// away, instead of after a re-authentication during which a 30-second code would expire.
//
// Adding an authenticator is guarded even though it strengthens the account: an authenticator is
// itself a step-up factor, so someone with a stolen session who could add their own would then pass
// every other prompt with it.
routes.post('/me/profile/2fa-otp/begin', accountManagementRateLimit, requireStepUpAuth(), userController.beginOtpEnrollment.controllerFn());
routes.post('/me/profile/2fa-otp', accountManagementRateLimit, userController.saveOtpAuthFactor.controllerFn());
// Turning on email 2FA is the one change here that needs no step-up: its codes go to the account's own
// address, which step-up already trusts, so it gives someone with a stolen session nothing new.
routes.post(
  '/me/profile/2fa/:type/:action',
  accountManagementRateLimit,
  requireStepUpAuth({ unless: ({ params }) => params.type === '2fa-email' && params.action === 'enable' }),
  userController.toggleEnableDisableAuthFactor.controllerFn(),
);
routes.delete('/me/profile/2fa/:type', accountManagementRateLimit, requireStepUpAuth(), userController.deleteAuthFactor.controllerFn());

/**
 * ************************************
 * Data History Sync Routes
 * ************************************
 */
routes.get('/data-sync/pull', dataSyncRateLimit, verifyEntitlement('recordSync'), dataSyncController.pull.controllerFn());
routes.post('/data-sync/push', dataSyncRateLimit, verifyEntitlement('recordSync'), dataSyncController.push.controllerFn());
routes.get('/data-sync/v2/pull', dataSyncRateLimit, verifyEntitlement('recordSync'), dataSyncController.pullV2.controllerFn());
routes.post('/data-sync/v2/sync', dataSyncRateLimit, verifyEntitlement('recordSync'), dataSyncController.syncV2.controllerFn());

/**
 * ************************************
 * orgsController Routes
 * ************************************
 */
routes.post('/orgs/health-check', verifyWebAppAllowed, orgsController.checkOrgHealth.controllerFn());
routes.get('/orgs', verifyWebAppAllowed, orgsController.getOrgs.controllerFn());
routes.patch('/orgs/:uniqueId', verifyWebAppAllowed, orgsController.updateOrg.controllerFn());
routes.delete('/orgs/:uniqueId', verifyWebAppAllowed, orgsController.deleteOrg.controllerFn());
routes.put('/orgs/:uniqueId/move', verifyWebAppAllowed, orgsController.moveOrg.controllerFn());

// DEPRECATED - /orgs/groups (remove this after some time)
routes.get('/jetstream-organizations', verifyWebAppAllowed, orgGroupController.getOrganizations.controllerFn());
routes.post('/jetstream-organizations', verifyWebAppAllowed, orgGroupController.createOrganization.controllerFn());
routes.put('/jetstream-organizations/:id', verifyWebAppAllowed, orgGroupController.updateOrganization.controllerFn());
routes.delete('/jetstream-organizations/:id', verifyWebAppAllowed, orgGroupController.deleteOrganization.controllerFn());

routes.get('/orgs/groups', verifyWebAppAllowed, orgGroupController.getOrganizations.controllerFn());
routes.post('/orgs/groups', verifyWebAppAllowed, orgGroupController.createOrganization.controllerFn());
routes.put('/orgs/groups/:id', verifyWebAppAllowed, orgGroupController.updateOrganization.controllerFn());
routes.delete('/orgs/groups/:id', verifyWebAppAllowed, orgGroupController.deleteOrganization.controllerFn());
routes.delete('/orgs/groups/:id/with-orgs', verifyWebAppAllowed, orgGroupController.deleteOrganizationWithOrgs.controllerFn());

// Salesforce Canvas app — personal authorized-orgs management (team members manage at the team level)
routes.get('/canvas-orgs', verifyEntitlement('salesforceCanvas'), canvasOrgController.getCanvasOrgs.controllerFn());
routes.post('/canvas-orgs', verifyEntitlement('salesforceCanvas'), canvasOrgController.createCanvasOrg.controllerFn());
routes.patch('/canvas-orgs/:id', verifyEntitlement('salesforceCanvas'), canvasOrgController.updateCanvasOrg.controllerFn());
routes.delete('/canvas-orgs/:id', verifyEntitlement('salesforceCanvas'), canvasOrgController.deleteCanvasOrg.controllerFn());

/**
 * ************************************
 * queryController Routes
 * ************************************
 */
routes.get('/describe', dfr, queryController.describe.controllerFn());
routes.get('/describe/:sobject', dfr, queryController.describeSObject.controllerFn());
routes.post('/query', dfr, queryController.query.controllerFn());
routes.get('/query-more', dfr, queryController.queryMore.controllerFn());

/**
 * ************************************
 * metadataToolingController Routes
 * ************************************
 */
routes.get('/metadata/describe', dfr, metadataToolingController.describeMetadata.controllerFn());
routes.post('/metadata/list', dfr, metadataToolingController.listMetadata.controllerFn());
routes.post('/metadata/read/:type', dfr, metadataToolingController.readMetadata.controllerFn());
routes.post('/metadata/deploy', dfr, metadataToolingController.deployMetadata.controllerFn());
// Content-Type=Application/zip
routes.post('/metadata/deploy-zip', dfr, metadataToolingController.deployMetadataZip.controllerFn());
routes.get('/metadata/deploy/:id', dfr, metadataToolingController.checkMetadataResults.controllerFn());
routes.post('/metadata/deploy/:id/quick-deploy', dfr, metadataToolingController.quickDeployValidation.controllerFn());
routes.post('/metadata/deploy/:id/cancel', dfr, metadataToolingController.cancelDeploy.controllerFn());
routes.post('/metadata/retrieve/list-metadata', dfr, metadataToolingController.retrievePackageFromLisMetadataResults.controllerFn());
routes.post('/metadata/retrieve/package-names', dfr, metadataToolingController.retrievePackageFromExistingServerPackages.controllerFn());
routes.post('/metadata/retrieve/manifest', dfr, metadataToolingController.retrievePackageFromManifest.controllerFn());
routes.get('/metadata/retrieve/check-results', dfr, metadataToolingController.checkRetrieveStatus.controllerFn());
routes.post(
  '/metadata/retrieve/check-and-redeploy',
  ensureTargetOrgExists,
  dfr,
  metadataToolingController.checkRetrieveStatusAndRedeploy.controllerFn(),
);
routes.post('/metadata/package-xml', dfr, metadataToolingController.getPackageXml.controllerFn());
routes.post('/apex/anonymous', dfr, metadataToolingController.anonymousApex.controllerFn());
routes.get('/apex/completions/:type', dfr, metadataToolingController.apexCompletions.controllerFn());

/**
 * ************************************
 * miscController Routes
 * ************************************
 */
routes.get('/file/stream-download', miscController.streamFileDownload.controllerFn());
// Submitted as a form post so the browser streams the file; a form cannot set headers, so the org id arrives in the query string
routes.post('/file/stream-download/zip', addOrgsToLocalFromHeaderOrQuery, miscController.streamFileDownloadToZip.controllerFn());
routes.post('/request', dfr, miscController.salesforceRequest.controllerFn());
routes.post('/request-manual', dfr, miscController.salesforceRequestManual.controllerFn());

/**
 * ************************************
 * recordController Routes
 * ************************************
 */
// handle multipart/form-data for binary uploads
routes.post('/record/upload', dfr, recordController.binaryUpload.controllerFn());
routes.post('/record/:operation/:sobject', dfr, recordController.recordOperation.controllerFn());

/**
 * ************************************
 * scratchOrgController Routes
 * The Dev Hub is the org on the request. Listing, deleting and user management go through the generic
 * query, record and request routes, these two exist because they need the connected app's credentials.
 * ************************************
 */
routes.post('/scratch-orgs', dfr, scratchOrgController.createScratchOrg.controllerFn());
routes.post('/scratch-orgs/:scratchOrgInfoId/connect', verifyWebAppAllowed, dfr, scratchOrgController.connectScratchOrg.controllerFn());

/**
 * ************************************
 * bulkApiController Routes
 * ************************************
 */
routes.post('/bulk', dfr, bulkApiController.createJob.controllerFn());
routes.get('/bulk/:jobId', dfr, bulkApiController.getJob.controllerFn());
routes.delete('/bulk/:jobId/:action', dfr, bulkApiController.closeOrAbortJob.controllerFn());
routes.post('/bulk/:jobId', dfr, bulkApiController.addBatchToJob.controllerFn());
routes.post('/bulk/zip/:jobId', dfr, bulkApiController.addBatchToJobWithBinaryAttachment.controllerFn());
// Streaming routes - no deferred middleware (data already flows as chunks)
routes.get('/bulk/download-all/:jobId', bulkApiController.downloadAllResults.controllerFn());
routes.get('/bulk/:jobId/:batchId', bulkApiController.downloadResults.controllerFn());

/**
 * ************************************
 * bulkQuery20ApiController Routes
 * These use the Bulk Query 2.0 API
 * ************************************
 */
routes.post('/bulk-query', dfr, bulkQuery20ApiController.createJob.controllerFn());
routes.get('/bulk-query', dfr, bulkQuery20ApiController.getJobs.controllerFn());
// Streaming route - no deferred middleware (data flows as CSV chunks)
routes.get('/bulk-query/:jobId/results', bulkQuery20ApiController.downloadResults.controllerFn());
routes.get('/bulk-query/:jobId', dfr, bulkQuery20ApiController.getJob.controllerFn());
routes.post('/bulk-query/:jobId/abort', dfr, bulkQuery20ApiController.abortJob.controllerFn());
routes.delete('/bulk-query/:jobId', dfr, bulkQuery20ApiController.deleteJob.controllerFn());

/**
 * ************************************
 * salesforceApiReqController Routes
 * ************************************
 */
routes.get('/salesforce-api/requests', salesforceApiReqController.getSalesforceApiRequests.controllerFn());

/**
 * ************************************
 * User Feedback Routes
 * ************************************
 */
routes.post('/feedback', feedbackRateLimit, feedbackUploadMiddleware.array('screenshots', 5), userFeedbackController.sendUserFeedbackEmail);

/**
 * ************************************
 * Test Endpoints (gated behind ENABLE_TEST_ENDPOINTS env var)
 * ************************************
 */
if (ENV.ENABLE_TEST_ENDPOINTS) {
  routes.get('/test/deferred-response', basicAuthMiddleware, dfr, testController.deferredResponse.controllerFn());
}

export default routes;
