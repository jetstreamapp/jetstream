import { ENV, getLogger, getSalesforceOauthClientConfig, isSalesforceEcaEnabled } from '@jetstream/api-config';
import { AuditLogAction, AuditLogResource, createTeamAuditLog } from '@jetstream/audit-logs';
import { getApiAddressFromReq } from '@jetstream/auth/server';
import { ApiConnection, ApiRequestError, getApiRequestFactoryFn } from '@jetstream/salesforce-api';
import * as oauthService from '@jetstream/salesforce-oauth';
import {
  ERROR_MESSAGES,
  SFDC_LOGIN_URL_PRE_RELEASE,
  SFDC_LOGIN_URL_PROD,
  SFDC_LOGIN_URL_SANDBOX,
  SFDC_LOGIN_URL_WELCOME,
  SFDC_MY_DOMAIN_LOGIN_URL_REGEX,
} from '@jetstream/shared/constants';
import { getErrorMessage } from '@jetstream/shared/utils';
import {
  getSalesforceOauthClient,
  Maybe,
  SALESFORCE_OAUTH_CLIENTS,
  SALESFORCE_OAUTH_ERROR_ECA_UNAVAILABLE,
  SalesforceOauthClient,
  SObjectOrganization,
} from '@jetstream/types';
import { ResponseBodyError } from 'oauth4webapi';
import { z } from 'zod';
import { checkFeatureFlag } from '../db/feature-flags.db';
import * as jetstreamOrganizationsDb from '../db/organization.db';
import * as salesforceOrgsDb from '../db/salesforce-org.db';
import * as userDbService from '../db/user.db';
import * as sfdcEncService from '../services/salesforce-org-encryption.service';
import { assertOrgConnectAllowed } from '../utils/access-profile.utils';
import { getDevClientOriginFromRequest } from '../utils/oauth.utils';
import { createRoute, RouteValidator } from '../utils/route.utils';

export interface OauthLinkParams {
  type: 'auth' | 'salesforce';
  error?: string;
  message?: string;
  clientUrl: string;
  data?: string;
  /** Salesforce OAuth app the authorization was attempted with, so the client can offer the other one after an error */
  oauthClient?: SalesforceOauthClient;
}

/**
 * The external client app can be used when it is configured and either it is turned on for the user, or the user
 * already has an org connected with it. The second case keeps those orgs reconnectable (an expired org can only be
 * reconnected) when the flag is off or has been rolled back.
 */
async function isEcaAvailableForUser(userId: string) {
  if (!isSalesforceEcaEnabled()) {
    return false;
  }
  if (await checkFeatureFlag({ userId, key: 'salesforce-eca-connection' })) {
    return true;
  }
  return await salesforceOrgsDb.hasOrgConnectedWithOauthClient(userId, 'ECA');
}

function getOauthLinkUrl(returnParams: OauthLinkParams) {
  return `/oauth-link/?${new URLSearchParams({ ...returnParams }).toString().replaceAll('+', '%20')}`;
}

export const routeDefinition = {
  salesforceOauthInitAuth: {
    controllerFn: () => salesforceOauthInitAuth,
    validators: {
      query: z.object({
        loginUrl: z.union([
          z.literal(SFDC_LOGIN_URL_PROD),
          z.literal(SFDC_LOGIN_URL_SANDBOX),
          z.literal(SFDC_LOGIN_URL_WELCOME),
          z.literal(SFDC_LOGIN_URL_PRE_RELEASE),
          z.string().regex(SFDC_MY_DOMAIN_LOGIN_URL_REGEX),
        ]),
        addLoginParam: z
          .enum(['true', 'false'])
          .optional()
          .transform((val) => val === 'true'),
        loginHint: z.string().optional(),
        orgGroupId: z.string().optional(),
        /** Salesforce OAuth app to connect with. Not set means the connected app. */
        oauthClient: z.enum(SALESFORCE_OAUTH_CLIENTS).optional(),
        // @deprecated - remove in near future once clients have switched to orgGroupId
        jetstreamOrganizationId: z.string().optional(),
      }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  salesforceOauthCallback: {
    controllerFn: () => salesforceOauthCallback,
    validators: {
      query: z.record(z.string(), z.string()),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
};

/**
 * Prepare SFDC auth and redirect to Salesforce
 * @param req
 * @param res
 */
const salesforceOauthInitAuth = createRoute(routeDefinition.salesforceOauthInitAuth.validators, async ({ query, user }, req, res) => {
  const { loginUrl, addLoginParam, loginHint, jetstreamOrganizationId, orgGroupId } = query;
  const oauthClient = getSalesforceOauthClient(query.oauthClient);
  const devClientUrl = getDevClientOriginFromRequest(req);

  // Requested by a client that is out of date, or by hand: the UI only offers it when it is available
  if (oauthClient === 'ECA' && !(await isEcaAvailableForUser(user.id))) {
    getLogger().warn({ userId: user.id, requestId: res.locals.requestId }, '[OAUTH][ERROR] External client app is not available');
    return res.redirect(
      getOauthLinkUrl({
        type: 'salesforce',
        clientUrl: devClientUrl || new URL(ENV.JETSTREAM_CLIENT_URL).origin,
        error: SALESFORCE_OAUTH_ERROR_ECA_UNAVAILABLE,
        message:
          'Connecting with the Jetstream external client app is not available for your account. Connect with the Jetstream connected app instead.',
        oauthClient,
      }),
    );
  }

  const { clientId, clientSecret, callbackUrl } = getSalesforceOauthClientConfig(oauthClient);
  const { authorizationUrl, code_verifier, nonce, state } = await oauthService.salesforceOauthInit({
    clientId,
    clientSecret,
    redirectUri: callbackUrl,
    loginUrl,
    addLoginParam,
    loginHint,
  });
  req.session.orgAuth = {
    code_verifier,
    nonce,
    state,
    loginUrl,
    orgGroupId: orgGroupId || jetstreamOrganizationId,
    clientUrl: devClientUrl,
    oauthClient,
  };
  res.redirect(authorizationUrl.toString());
});

/**
 * Prepare SFDC auth and redirect to Salesforce
 * @param req
 * @param res
 */
const salesforceOauthCallback = createRoute(
  routeDefinition.salesforceOauthCallback.validators,
  async ({ query: queryParams, user }, req, res) => {
    // Read before the try block clears req.session.orgAuth below; in development this is the dev
    // server origin that opened the popup, which is what the result must be posted back to.
    const clientUrl = req.session.orgAuth?.clientUrl || new URL(ENV.JETSTREAM_CLIENT_URL).origin;
    const returnParams: OauthLinkParams = {
      type: 'salesforce',
      clientUrl,
    };
    // An authorization started before this was stored in the session can only have been for the connected app
    const oauthClient = req.session.orgAuth ? getSalesforceOauthClient(req.session.orgAuth.oauthClient) : null;
    if (oauthClient) {
      returnParams.oauthClient = oauthClient;
    }

    try {
      const orgAuth = req.session.orgAuth;
      req.session.orgAuth = undefined;

      // ERROR PATH
      if (queryParams.error) {
        const { error, message } = oauthService.getSalesforceOauthErrorForClient({
          error: queryParams.error,
          errorDescription: queryParams.error_description,
          oauthClient,
        });
        returnParams.error = error;
        returnParams.message = message;
        getLogger().warn(
          {
            hasCode: !!queryParams.code,
            error: queryParams.error,
            error_description: queryParams.error_description,
            hasState: !!queryParams.state,
            oauthClient,
            requestId: res.locals.requestId,
          },
          '[OAUTH][ERROR] %s',
          queryParams.error,
        );
        return res.redirect(getOauthLinkUrl(returnParams));
      } else if (!orgAuth) {
        returnParams.error = 'Authentication Error';
        returnParams.message = queryParams.error_description
          ? (queryParams.error_description as string)
          : 'There was an error authenticating with Salesforce.';
        getLogger().warn(
          {
            hasCode: !!queryParams.code,
            error: queryParams.error,
            error_description: queryParams.error_description,
            hasState: !!queryParams.state,
            requestId: res.locals.requestId,
          },
          '[OAUTH][ERROR] Missing orgAuth from session',
        );
        return res.redirect(getOauthLinkUrl(returnParams));
      }

      const { code_verifier, nonce, state, loginUrl, orgGroupId } = orgAuth;
      // The code can only be exchanged by the app the authorization was started with
      const { clientId, clientSecret, callbackUrl } = getSalesforceOauthClientConfig(oauthClient);

      const { access_token, refresh_token, userInfo } = await oauthService.salesforceOauthCallback(
        {
          clientId,
          clientSecret,
          redirectUri: callbackUrl,
          loginUrl,
        },
        new URLSearchParams(queryParams),
        {
          code_verifier,
          nonce,
          state,
        },
      );

      const jetstreamConn = new ApiConnection({
        apiRequestAdapter: getApiRequestFactoryFn(fetch),
        userId: userInfo.user_id as string,
        organizationId: userInfo.organization_id as string,
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        accessToken: access_token!,
        apiVersion: ENV.SFDC_API_VERSION,
        instanceUrl: (userInfo.urls?.custom_domain as string) || loginUrl,
        refreshToken: refresh_token,
        logger: getLogger(),
        enableLogging: ENV.LOG_LEVEL === 'trace',
      });

      const { salesforceOrg, created } = await initConnectionFromOAuthResponse({
        jetstreamConn,
        userId: user.id,
        orgGroupId,
        oauthClient: getSalesforceOauthClient(orgAuth.oauthClient),
      });

      const teamId = await userDbService.findActiveTeamIdForUser(user.id);
      if (teamId) {
        createTeamAuditLog({
          userId: user.id,
          teamId,
          action: created ? AuditLogAction.ORG_ADDED : AuditLogAction.ORG_REACTIVATED,
          resource: AuditLogResource.SALESFORCE_ORG,
          resourceId: salesforceOrg.uniqueId,
          metadata: {
            uniqueId: salesforceOrg.uniqueId,
            username: salesforceOrg.username,
            orgName: salesforceOrg.orgName,
            loginUrl: salesforceOrg.loginUrl,
            instanceUrl: salesforceOrg.instanceUrl,
            isSandbox: salesforceOrg.orgIsSandbox,
          },
          ipAddress: res.locals.ipAddress || getApiAddressFromReq(req),
          userAgent: req.get('user-agent'),
        });
      }

      returnParams.data = JSON.stringify(salesforceOrg);
      return res.redirect(getOauthLinkUrl(returnParams));
    } catch (ex) {
      let errorLogObj: Record<string, any> = { err: ex };

      returnParams.error = getErrorMessage(ex) || 'Unexpected Error';
      returnParams.message = queryParams.error_description
        ? (queryParams.error_description as string)
        : 'There was an error authenticating with Salesforce.';

      if (ex instanceof ResponseBodyError) {
        const { error, message } = oauthService.getSalesforceOauthErrorForClient({
          error: ex.error,
          errorDescription: ex.error_description && `There was an error authenticating with Salesforce. ${ex.error_description}`,
          oauthClient,
        });
        returnParams.error = error;
        returnParams.message = message;
        errorLogObj = {
          ...errorLogObj,
          responseError: {
            error: ex.error,
            error_description: ex.error_description,
          },
        };
      }

      getLogger().warn(errorLogObj, '[OAUTH][ERROR]');

      return res.redirect(getOauthLinkUrl(returnParams));
    }
  },
);

export async function initConnectionFromOAuthResponse({
  jetstreamConn,
  userId,
  orgGroupId,
  oauthClient,
}: {
  jetstreamConn: ApiConnection;
  userId: string;
  orgGroupId?: Maybe<string>;
  /** Salesforce OAuth app that issued the connection's tokens. Required: storing the wrong app breaks every refresh. */
  oauthClient: SalesforceOauthClient;
}) {
  const identity = await jetstreamConn.org.identity();
  let companyInfoRecord: SObjectOrganization | undefined;

  try {
    const { queryResults: results } = await jetstreamConn.query.query<SObjectOrganization>(
      `SELECT Id, Name, Country, OrganizationType, InstanceName, IsSandbox, LanguageLocaleKey, NamespacePrefix, TrialExpirationDate FROM Organization`,
    );
    if (results.totalSize > 0) {
      companyInfoRecord = results.records[0];
    }
  } catch (ex) {
    getLogger().warn({ userId, err: ex }, 'Error getting org info %o', ex);
    if (ex instanceof ApiRequestError && ERROR_MESSAGES.SFDC_REST_API_NOT_ENABLED.test(getErrorMessage(ex))) {
      throw new Error(ERROR_MESSAGES.SFDC_REST_API_NOT_ENABLED_MSG);
    }
  }

  const orgName = companyInfoRecord?.Name || 'Unknown Organization';

  const encryptedTokens = await sfdcEncService.encryptAccessToken({
    accessToken: jetstreamConn.sessionInfo.accessToken,
    refreshToken: jetstreamConn.sessionInfo.refreshToken || '',
    userId,
  });

  const salesforceOrgUi: Parameters<typeof salesforceOrgsDb.createOrUpdateSalesforceOrg>[1] = {
    uniqueId: `${jetstreamConn.sessionInfo.organizationId}-${jetstreamConn.sessionInfo.userId}`,
    accessToken: encryptedTokens,
    oauthClient,
    instanceUrl: jetstreamConn.sessionInfo.instanceUrl,
    loginUrl: jetstreamConn.sessionInfo.instanceUrl,
    userId: identity.user_id,
    email: identity.email,
    organizationId: identity.organization_id,
    username: identity.username,
    displayName: identity.display_name,
    thumbnail: identity.photos?.thumbnail,
    orgName,
    orgCountry: companyInfoRecord?.Country,
    orgOrganizationType: companyInfoRecord?.OrganizationType,
    orgInstanceName: companyInfoRecord?.InstanceName,
    orgIsSandbox: companyInfoRecord?.IsSandbox,
    orgLanguageLocaleKey: companyInfoRecord?.LanguageLocaleKey,
    orgNamespacePrefix: companyInfoRecord?.NamespacePrefix,
    orgTrialExpirationDate: companyInfoRecord?.TrialExpirationDate,
  };

  if (orgGroupId) {
    try {
      salesforceOrgUi.jetstreamOrganizationId = (await jetstreamOrganizationsDb.findById({ id: orgGroupId, userId })).id;
    } catch (ex) {
      getLogger().warn(
        { userId, jetstreamOrganizationId: orgGroupId, err: ex },
        'Error getting jetstream org with provided id %s',
        getErrorMessage(ex),
      );
    }
  }

  // Same match createOrUpdateSalesforceOrg uses to replace a sandbox that was refreshed (new org id, same username)
  const existingOrgs = await salesforceOrgsDb.findByUserId(userId);
  const isExistingOrg = existingOrgs.some(
    ({ uniqueId, username }) => uniqueId === salesforceOrgUi.uniqueId || (!!identity.username && username === identity.username),
  );
  await assertOrgConnectAllowed(userId, { isExistingOrg });

  const { org: salesforceOrg, created, replacedCredentials } = await salesforceOrgsDb.createOrUpdateSalesforceOrg(userId, salesforceOrgUi);

  // Only once the new tokens are stored, so a failed reconnect never leaves the org without a working authorization
  await revokeReplacedAuthorization({ replacedCredentials, oauthClient, userId });

  return { salesforceOrg, created };
}

/**
 * Ends the authorization an org had with one Salesforce OAuth app after it was reconnected with the other.
 *
 * Reconnecting with the same app replaces the stored refresh token, but a refresh token belongs to the app that issued
 * it: after a switch the old one would stay valid in Salesforce with nothing left that stores or uses it. It is
 * revoked as the app that issued it.
 *
 * Best effort. The reconnect has already succeeded and the old authorization is unreachable either way, so a failure
 * is logged and never surfaced.
 */
export async function revokeReplacedAuthorization({
  replacedCredentials,
  oauthClient,
  userId,
}: {
  replacedCredentials: Maybe<salesforceOrgsDb.ReplacedSalesforceOrgCredentials>;
  /** App the org is connected with now */
  oauthClient: SalesforceOauthClient;
  userId: string;
}): Promise<void> {
  if (!replacedCredentials || replacedCredentials.oauthClient === oauthClient) {
    return;
  }
  const logContext = { userId, replacedOauthClient: replacedCredentials.oauthClient, oauthClient };
  try {
    const [replacedAccessToken, replacedRefreshToken] = await sfdcEncService.decryptAccessToken({
      encryptedAccessToken: replacedCredentials.encryptedAccessToken,
      userId,
    });
    // Nothing to revoke: the stored value was unreadable, or had already been scrubbed by the expiration cron
    if (replacedAccessToken === sfdcEncService.DUMMY_INVALID_ENCRYPTED_TOKEN || !replacedRefreshToken) {
      return;
    }
    const { clientId, clientSecret } = getSalesforceOauthClientConfig(replacedCredentials.oauthClient);
    await oauthService.salesforceOauthRevoke({ clientId, clientSecret, loginUrl: replacedCredentials.instanceUrl }, replacedRefreshToken);
    getLogger().info(logContext, '[OAUTH][REVOKE] Revoked the authorization of the Salesforce OAuth app the org was switched from');
  } catch (ex) {
    getLogger().warn(
      { ...logContext, err: ex },
      '[OAUTH][REVOKE] Unable to revoke the authorization of the Salesforce OAuth app the org was switched from',
    );
  }
}
