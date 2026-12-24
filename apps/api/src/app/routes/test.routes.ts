/* eslint-disable @typescript-eslint/no-non-null-assertion */
import { ENV, logger } from '@jetstream/api-config';
import { ApiConnection, getApiRequestFactoryFn } from '@jetstream/salesforce-api';
import { salesforceLoginJwtBearer } from '@jetstream/salesforce-oauth';
import express, { Router } from 'express';
import { initConnectionFromOAuthResponse } from '../controllers/oauth.controller';
import { enableFeatureFlagForUser } from '../db/feature-flags.db';
import { grantAnalysisToolsEntitlementForUser } from '../db/subscription.db';
import { NotAllowedError } from '../utils/error-handler';
import { isLoopbackAddress } from '../utils/network.utils';
import { sendJson } from '../utils/response.handlers';

const routes: express.Router = Router();

routes.use((req, _, next) => {
  const E2E_LOGIN_URL = process.env.E2E_LOGIN_URL;
  const E2E_LOGIN_USERNAME = process.env.E2E_LOGIN_USERNAME;
  const SFDC_CI_CONSUMER_KEY = process.env.SFDC_CI_CONSUMER_KEY;
  const SFDC_CI_PRIVATE_KEY_BASE64 = process.env.SFDC_CI_PRIVATE_KEY_BASE64;

  // Only a caller on this machine may use these routes. The TCP peer address is checked rather than `req.hostname`,
  // which is taken from the Host / X-Forwarded-Host headers (the app trusts its proxy) and so is client-controlled.
  // The E2E suite (CI and `pnpm e2e:local`) runs Playwright on the same host as the api server, so it still qualifies.
  if (
    !E2E_LOGIN_URL ||
    !E2E_LOGIN_USERNAME ||
    !SFDC_CI_PRIVATE_KEY_BASE64 ||
    !SFDC_CI_CONSUMER_KEY ||
    !ENV.EXAMPLE_USER ||
    !isLoopbackAddress(req.socket?.remoteAddress)
  ) {
    return next(new NotAllowedError('Route not allowed in this environment'));
  }
  next();
});

/**
 * Create an org for the integration user to use in testing
 * Uses JWT bearer flow to avoid interactive browser login
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
routes.post('/e2e-integration-org', async (_: express.Request, res: express.Response, next: express.NextFunction) => {
  const E2E_LOGIN_URL = process.env.E2E_LOGIN_URL!;
  const E2E_LOGIN_USERNAME = process.env.E2E_LOGIN_USERNAME!;
  const SFDC_CI_CONSUMER_KEY = process.env.SFDC_CI_CONSUMER_KEY!;
  const privateKey = Buffer.from(process.env.SFDC_CI_PRIVATE_KEY_BASE64!, 'base64').toString('utf-8');

  const { id, access_token, instance_url } = await salesforceLoginJwtBearer({
    clientId: SFDC_CI_CONSUMER_KEY,
    privateKey,
    loginUrl: E2E_LOGIN_URL,
    username: E2E_LOGIN_USERNAME,
  });
  const [userId, organizationId] = new URL(id).pathname.split('/').reverse();

  logger.info({ organizationId, userId });

  const jetstreamConn = new ApiConnection({
    apiRequestAdapter: getApiRequestFactoryFn(fetch),
    userId,
    organizationId,
    accessToken: access_token,
    apiVersion: ENV.SFDC_API_VERSION,
    instanceUrl: instance_url,
    enableLogging: false,
    logger,
  });

  const { salesforceOrg } = await initConnectionFromOAuthResponse({
    jetstreamConn,
    userId: ENV.EXAMPLE_USER!.id,
    oauthClient: 'CONNECTED_APP',
  });

  // Exercise the Analysis Tools in E2E as if fully rolled out + entitled: enable the rollout flag (off by
  // default in code) so the cards/nav render, and grant the paid-only entitlement so they render unlocked
  // (a locked card renders its links as plain text, which the routing nav tests cannot click).
  await enableFeatureFlagForUser({ userId: ENV.EXAMPLE_USER!.id, key: 'analysis-tools' });
  await grantAnalysisToolsEntitlementForUser(ENV.EXAMPLE_USER!.id);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sendJson(res as any, salesforceOrg);
});

export default routes;
