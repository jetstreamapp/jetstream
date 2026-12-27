import { ApiRequestError, TransientRefreshError } from '@jetstream/salesforce-api';
import { ERROR_MESSAGES } from '@jetstream/shared/constants';
import { SObjectOrganization } from '@jetstream/types';
import { z } from 'zod';
import * as dataService from '../services/persistence.service';
import { createRoute, handleErrorResponse, handleJsonResponse, RouteValidator } from '../utils/route.utils';

export const routeDefinition = {
  getOrgs: {
    controllerFn: () => getOrgs,
    validators: { hasSourceOrg: false } satisfies RouteValidator,
  },
  updateOrg: {
    controllerFn: () => updateOrg,
    validators: {
      params: z.object({
        uniqueId: z.string().min(1),
      }),
      body: z.object({
        label: z.string(),
        color: z.string().nullish(),
      }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  deleteOrg: {
    controllerFn: () => deleteOrg,
    validators: {
      params: z.object({
        uniqueId: z.string().min(1),
      }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
  checkOrgHealth: {
    controllerFn: () => checkOrgHealth,
    validators: {} satisfies RouteValidator,
  },
  moveOrg: {
    controllerFn: () => moveOrg,
    validators: {
      params: z.object({
        uniqueId: z.string().min(1),
      }),
      body: z.object({
        orgGroupId: z.uuid().nullish(),
      }),
      hasSourceOrg: false,
    } satisfies RouteValidator,
  },
};

const getOrgs = createRoute(routeDefinition.getOrgs.validators, async ({}) => {
  try {
    const orgs = dataService.getSalesforceOrgs().map((org) => ({ ...org, accessToken: undefined }));

    return handleJsonResponse(orgs);
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});

const updateOrg = createRoute(routeDefinition.updateOrg.validators, async ({ body, params }) => {
  try {
    const { uniqueId } = params;
    const orgs = dataService.updateSalesforceOrg(uniqueId, body).map((org) => ({ ...org, accessToken: undefined }));

    return handleJsonResponse(orgs);
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});

const deleteOrg = createRoute(routeDefinition.deleteOrg.validators, async ({ params }) => {
  try {
    const { uniqueId } = params;
    const orgs = dataService.removeSalesforceOrg(uniqueId).map((org) => ({ ...org, accessToken: undefined }));

    return handleJsonResponse(orgs);
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});

/** Salesforce answered and refused the credentials, as opposed to being unreachable or temporarily unavailable */
function isRejectedCredentialsError(ex: unknown): boolean {
  return ex instanceof ApiRequestError && (ex.status === 401 || ex.status === 403 || ex.message === ERROR_MESSAGES.SFDC_EXPIRED_TOKEN);
}

/**
 * Check if the org is still valid
 * This can be used to retry an org that has been marked as invalid
 */
const checkOrgHealth = createRoute(routeDefinition.checkOrgHealth.validators, async ({ jetstreamConn, org }) => {
  try {
    if (!org || !jetstreamConn) {
      return handleErrorResponse(new Error('Invalid org or connection'));
    }
    const accountScope = dataService.captureAccountScope();
    let connectionError = org?.connectionError;

    try {
      await jetstreamConn?.org.identity();
      connectionError = null;
    } catch (ex) {
      // Being offline says nothing about the credentials, so the org keeps whatever state it had
      if (ex instanceof TransientRefreshError || !isRejectedCredentialsError(ex)) {
        throw ex;
      }
      connectionError = ERROR_MESSAGES.SFDC_EXPIRED_TOKEN;
    }

    // Ensure full API access, identity API works even without API access
    if (!connectionError) {
      // ensure api access is enabled
      try {
        await jetstreamConn.query.query<SObjectOrganization>(`SELECT Id, TrialExpirationDate FROM Organization`);
        connectionError = null;
      } catch (ex) {
        if (ex instanceof TransientRefreshError) {
          throw ex;
        }
        if (ex instanceof ApiRequestError && ERROR_MESSAGES.SFDC_REST_API_NOT_ENABLED.test(ex.message)) {
          connectionError = ERROR_MESSAGES.SFDC_REST_API_NOT_ENABLED_MSG;
        }
      }
    }

    // Another account signed in while Salesforce was answering: this result is about the previous account's connection,
    // and the new account may have the same org saved. Reported without the connection-error header for the same reason.
    if (!dataService.isAccountScopeCurrent(accountScope)) {
      throw new Error('The desktop account changed during the Salesforce request');
    }

    if (connectionError !== org.connectionError) {
      dataService.updateSalesforceOrg_UNSAFE(org.uniqueId, { connectionError });
    }

    if (connectionError) {
      return handleErrorResponse(new Error(connectionError));
    }

    return handleJsonResponse();
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});

const moveOrg = createRoute(routeDefinition.moveOrg.validators, async ({ body, params }) => {
  try {
    const { uniqueId } = params;
    const { salesforceOrgs } = dataService.moveSalesforceOrgToJetstreamOrg({
      uniqueId,
      orgGroupId: body.orgGroupId ?? null,
    });
    const movedOrg = salesforceOrgs.find((org) => org.uniqueId === uniqueId);
    return handleJsonResponse(movedOrg && { ...movedOrg, accessToken: undefined });
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});
