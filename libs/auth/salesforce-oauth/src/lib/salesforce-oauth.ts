import type { DpopSigner } from '@jetstream/salesforce-api';
import { Maybe, SalesforceUserInfo } from '@jetstream/types';
import { createHmac, timingSafeEqual } from 'node:crypto';
import * as oauth from 'oauth4webapi';
import z from 'zod';
import { getSalesforceOrigin } from './salesforce-url';

type OauthParams = {
  loginUrl: string;
  clientId: string;
  /**
   * Client secret is optional for public clients
   */
  clientSecret?: string;
};

type OauthInitParams = OauthParams & {
  redirectUri: string;
  addLoginParam?: Maybe<boolean>;
  loginHint?: Maybe<string>;
  /**
   * Thumbprint of the DPoP public key (`dpop_jkt`). Binds the authorization code to the key, so the code can only be
   * redeemed with a proof signed by it. Required once the connected app has Require DPoP turned on.
   */
  dpopKeyThumbprint?: Maybe<string>;
};

type OauthCallbackParams = OauthParams & {
  redirectUri: string;
};

/**
 * Initialize Salesforce Auth Client and Authorization Server
 */
function getSalesforceAuthClientAndServer({ clientId, loginUrl, clientSecret }: OauthParams) {
  /**
   * Every endpoint below is built from this value and the token endpoint receives the client secret, so only a bare
   * `https://<host>.salesforce.com` origin is used. Enforced here, rather than left to callers, so that it also holds
   * for a login url that was stored before callers validated it (e.g. inside an already-issued Canvas OAuth state).
   */
  let salesforceOrigin: string;
  try {
    salesforceOrigin = getSalesforceOrigin(loginUrl);
  } catch {
    throw new Error('Invalid Salesforce login URL');
  }

  /**
   * To avoid having to callout to Salesforce's discovery endpoint,
   * we are manually creating the AuthorizationServer object
   * https://login.salesforce.com/.well-known/openid-configuration
   *
   * const as = await oauth
   *   .discoveryRequest(issuer, { algorithm })
   *   .then((response) => oauth.processDiscoveryResponse(issuer, response))
   */
  const authServer: oauth.AuthorizationServer = {
    authorization_endpoint: `${salesforceOrigin}/services/oauth2/authorize`,
    claims_supported: [
      'active',
      'address',
      'email',
      'email_verified',
      'family_name',
      'given_name',
      'is_app_installed',
      'language',
      'locale',
      'name',
      'nickname',
      'organization_id',
      'phone_number',
      'phone_number_verified',
      'photos',
      'picture',
      'preferred_username',
      'profile',
      'sub',
      'updated_at',
      'urls',
      'user_id',
      'user_type',
      'zoneinfo',
    ],
    display_values_supported: ['page', 'popup', 'touch'],
    end_session_endpoint: `${salesforceOrigin}/services/oauth2/logout`,
    id_token_signing_alg_values_supported: ['RS256'],
    introspection_endpoint: `${salesforceOrigin}/services/oauth2/introspect`,
    issuer: salesforceOrigin,
    jwks_uri: `${salesforceOrigin}/id/keys`,
    registration_endpoint: `${salesforceOrigin}/services/oauth2/register`,
    response_types_supported: ['code', 'token', 'token id_token'],
    revocation_endpoint: `${salesforceOrigin}/services/oauth2/revoke`,
    scopes_supported: ['openid', 'api', 'web', 'refresh_token'],
    subject_types_supported: ['public'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'private_key_jwt'],
    token_endpoint: `${salesforceOrigin}/services/oauth2/token`,
    userinfo_endpoint: `${salesforceOrigin}/services/oauth2/userinfo`,
  };

  const authClient: oauth.Client = {
    client_id: clientId,
  };

  const clientAuth = clientSecret ? oauth.ClientSecretPost(clientSecret) : oauth.None();

  return { authClient, authServer, clientAuth };
}

/**
 * Get redirectUrl and authData for Salesforce OAuth
 */
export async function salesforceOauthInit({
  clientId,
  clientSecret,
  loginUrl,
  redirectUri,
  addLoginParam = false,
  loginHint,
  dpopKeyThumbprint,
}: OauthInitParams) {
  const { authServer } = getSalesforceAuthClientAndServer({ clientId, clientSecret, loginUrl });

  const nonce = oauth.generateRandomNonce();
  const code_verifier = oauth.generateRandomCodeVerifier();
  const state = oauth.generateRandomState();
  const code_challenge = await oauth.calculatePKCECodeChallenge(code_verifier);

  const authorizationUrl = new URL(authServer.authorization_endpoint!);
  authorizationUrl.searchParams.set('client_id', clientId);
  authorizationUrl.searchParams.set('redirect_uri', redirectUri);
  authorizationUrl.searchParams.set('response_type', 'code');
  authorizationUrl.searchParams.set('state', state);
  authorizationUrl.searchParams.set('scope', 'api web refresh_token');
  authorizationUrl.searchParams.set('display', 'popup');
  authorizationUrl.searchParams.set('prompt', 'login');
  authorizationUrl.searchParams.set('nonce', nonce);
  authorizationUrl.searchParams.set('code_challenge', code_challenge);
  authorizationUrl.searchParams.set('code_challenge_method', 'S256');

  if (loginHint) {
    authorizationUrl.searchParams.set('login_hint', loginHint);
  }
  if (addLoginParam) {
    authorizationUrl.searchParams.set('login', 'true');
  }
  if (dpopKeyThumbprint) {
    authorizationUrl.searchParams.set('dpop_jkt', dpopKeyThumbprint);
  }

  return { code_verifier, nonce, state, authorizationUrl };
}

/**
 * Verify OAuth callback and get access_token, refresh_token, and userInfo
 *
 * With `dpopKeyPair` the code is redeemed with a DPoP proof and the tokens come back bound to that key. The nonce
 * Salesforce issued along the way is returned as well, because every later API request has to send it.
 */
export async function salesforceOauthCallback(
  { clientId, clientSecret, loginUrl, redirectUri }: OauthCallbackParams,
  callbackQueryParams: URLSearchParams,
  authData: {
    code_verifier: string;
    nonce: string;
    state: string;
  },
  { dpopKeyPair }: { dpopKeyPair?: CryptoKeyPair } = {},
) {
  const { authClient, authServer, clientAuth } = getSalesforceAuthClientAndServer({ clientId, clientSecret, loginUrl });
  const params = oauth.validateAuthResponse(authServer, authClient, callbackQueryParams, authData.state);

  let dpopNonce: string | undefined;
  const fetchAndCaptureDpopNonce: typeof fetch = async (...args) => {
    const response = await fetch(...args);
    dpopNonce = response.headers.get('dpop-nonce') ?? dpopNonce;
    return response;
  };
  const dpopOptions = dpopKeyPair ? { DPoP: oauth.DPoP(authClient, dpopKeyPair), [oauth.customFetch]: fetchAndCaptureDpopNonce } : {};

  const requestTokens = async () => {
    const response = await oauth.authorizationCodeGrantRequest(
      authServer,
      authClient,
      clientAuth,
      params,
      redirectUri,
      authData.code_verifier,
      dpopOptions,
    );
    return await oauth.processAuthorizationCodeResponse(authServer, authClient, response);
  };

  // Salesforce refuses the first proof to hand out the nonce it wants in the next one, without spending the code
  const tokenSet = await requestTokens().catch((ex) => {
    if (dpopKeyPair && oauth.isDPoPNonceError(ex)) {
      return requestTokens();
    }
    throw ex;
  });

  const { id, access_token, refresh_token } = tokenSet;
  if (!access_token) {
    throw new Error('Missing access_token in token response');
  }
  const userInfoResponse = await oauth.userInfoRequest(authServer, authClient, tokenSet.access_token, dpopOptions);
  const userInfo = (await oauth.processUserInfoResponse(
    authServer,
    authClient,
    id as string,
    userInfoResponse,
  )) as unknown as SalesforceUserInfo;

  return {
    access_token,
    refresh_token,
    userInfo,
    /** False when a key was offered but Salesforce still issued bearer tokens, which must then be used as such */
    isDpopBound: tokenSet.token_type === 'dpop',
    dpopNonce,
  };
}

/**
 * Refresh Salesforce OAuth access_token using refresh_token
 */
export async function salesforceOauthRefresh(
  {
    clientId,
    clientSecret,
    loginUrl,
  }: {
    loginUrl: string;
    clientId: string;
    clientSecret?: string;
  },
  refreshToken: string,
) {
  const { authClient, authServer, clientAuth } = getSalesforceAuthClientAndServer({ clientId, clientSecret, loginUrl });

  const response = await oauth.refreshTokenGrantRequest(authServer, authClient, clientAuth, refreshToken);
  const tokenSet = await oauth.processRefreshTokenResponse(authServer, authClient, response);

  const { access_token } = tokenSet;
  return {
    access_token,
  };
}

const CanvasAuthStateSchema = z.object({
  originalState: z.string(),
  code_verifier: z.string(),
  nonce: z.string(),
  loginUrl: z.string(),
});

const SignedCanvasAuthStateSchema = z.object({
  payload: z.string(),
  signature: z.string(),
});

function signState(stateJson: string, secret: string): string {
  const signature = createHmac('sha256', secret).update(stateJson).digest('base64');
  const signed = JSON.stringify({ payload: stateJson, signature });
  return Buffer.from(signed).toString('base64');
}

function verifyAndParseState(encodedState: string, secret: string) {
  const { payload, signature } = SignedCanvasAuthStateSchema.parse(JSON.parse(Buffer.from(encodedState, 'base64').toString('utf-8')));
  const expectedSignature = createHmac('sha256', secret).update(payload).digest('base64');

  const sigBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expectedSignature);
  if (sigBuffer.length !== expectedBuffer.length || !timingSafeEqual(sigBuffer, expectedBuffer)) {
    throw new Error('State parameter signature verification failed — possible tampering.');
  }

  return CanvasAuthStateSchema.parse(JSON.parse(payload));
}

export async function SalesforceCanvasOauthInit({ clientId, clientSecret, loginUrl, redirectUri }: OauthInitParams) {
  const { authServer } = getSalesforceAuthClientAndServer({ clientId, clientSecret, loginUrl });

  const nonce = oauth.generateRandomNonce();
  const code_verifier = oauth.generateRandomCodeVerifier();
  const originalState = oauth.generateRandomState();
  const code_challenge = await oauth.calculatePKCECodeChallenge(code_verifier);

  const authorizationUrl = new URL(authServer.authorization_endpoint!);
  authorizationUrl.searchParams.set('client_id', clientId);
  authorizationUrl.searchParams.set('redirect_uri', redirectUri);
  authorizationUrl.searchParams.set('response_type', 'code');
  authorizationUrl.searchParams.set('scope', 'api web refresh_token');
  authorizationUrl.searchParams.set('display', 'popup');
  authorizationUrl.searchParams.set('prompt', 'login');
  authorizationUrl.searchParams.set('nonce', nonce);
  authorizationUrl.searchParams.set('code_challenge', code_challenge);
  authorizationUrl.searchParams.set('code_challenge_method', 'S256');

  // Encode PKCE values in the state parameter, signed with HMAC to prevent tampering
  const stateData = CanvasAuthStateSchema.parse({
    originalState,
    code_verifier,
    nonce,
    loginUrl,
  });

  const state = JSON.stringify(stateData);
  authorizationUrl.searchParams.set('state', signState(state, clientSecret!));

  return { code_verifier, nonce, state, authorizationUrl };
}

export async function salesforceCanvasOauthCallback(
  { clientId, clientSecret, redirectUri }: Omit<OauthCallbackParams, 'loginUrl'>,
  callbackQueryParams: URLSearchParams,
  state: string,
) {
  const { code_verifier, loginUrl } = verifyAndParseState(state, clientSecret!);

  const { authClient, authServer, clientAuth } = getSalesforceAuthClientAndServer({ clientId, clientSecret, loginUrl });

  const params = oauth.validateAuthResponse(authServer, authClient, callbackQueryParams, state);

  const response = await oauth.authorizationCodeGrantRequest(authServer, authClient, clientAuth, params, redirectUri, code_verifier);

  const tokenSet = await oauth.processAuthorizationCodeResponse(authServer, authClient, response);

  const { id, access_token } = tokenSet;
  if (!access_token) {
    throw new Error('Missing access_token in token response');
  }
  const userInfoResponse = await oauth.userInfoRequest(authServer, authClient, tokenSet.access_token);
  const userInfo = (await oauth.processUserInfoResponse(
    authServer,
    authClient,
    id as string,
    userInfoResponse,
  )) as unknown as SalesforceUserInfo;

  return {
    access_token,
    // refresh_token,
    userInfo,
  };
}

/**
 * Login to Salesforce using username and password
 *
 * This is only used in tests to get an access_token to avoid having to go through OAuth+redirect flow
 */
export async function salesforceLoginJwtBearer({
  clientId,
  privateKey,
  loginUrl,
  username,
}: {
  clientId: string;
  privateKey: string;
  loginUrl: string;
  username: string;
}): Promise<{
  access_token: string;
  instance_url: string;
  id: string;
  token_type: string;
  issued_at: string;
  signature: string;
}> {
  const header = { alg: 'RS256' };
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: clientId,
    sub: username,
    aud: loginUrl,
    exp: now + 300,
  };

  const encode = (obj: Record<string, unknown>) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const signingInput = `${encode(header)}.${encode(claims)}`;

  const { createSign } = await import('node:crypto');
  const sign = createSign('RSA-SHA256');
  sign.update(signingInput);
  const signature = sign.sign(privateKey, 'base64url');

  const assertion = `${signingInput}.${signature}`;

  const response = await fetch(`${loginUrl}/services/oauth2/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  });

  const body = await response.json();

  if (!response.ok || !body.access_token) {
    throw new Error(`Salesforce JWT login failed: ${JSON.stringify(body)}`);
  }

  return body;
}

/** The access token is sent to the instance url from here on, so it has to be a Salesforce host */
function isSalesforceHttpsUrl(value: string): boolean {
  try {
    const { protocol, hostname } = new URL(value);
    return protocol === 'https:' && hostname.endsWith('.salesforce.com');
  } catch {
    return false;
  }
}

const ScratchOrgTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  token_type: z.string().optional(),
  instance_url: z.string().refine(isSalesforceHttpsUrl),
  // Identity url, e.g. https://login.salesforce.com/id/<organizationId>/<userId>
  id: z.url(),
});

const SCRATCH_ORG_TOKEN_REQUEST_TIMEOUT_MS = 30_000;

export class ScratchOrgAuthCodeExchangeError extends Error {
  constructor(
    message: string,
    /**
     * True when Salesforce did not give an answer (it could not be reached, or the request timed out), so the exchange
     * is worth attempting again. The code is almost certainly unspent, but a response lost in transit cannot be ruled
     * out. False when Salesforce answered and refused the code, which is final.
     */
    public readonly isUnreachable: boolean,
    public readonly error?: string,
  ) {
    super(message);
    this.name = 'ScratchOrgAuthCodeExchangeError';
  }
}

/**
 * Exchange the `AuthCode` Salesforce stores on a ScratchOrgInfo record for tokens.
 *
 * When a scratch org is requested with our connected app's consumer key and callback url, the signup process
 * pre-authorizes that app for the scratch org's admin user and issues an authorization code. No user ever visits the
 * authorize endpoint, so there is no state, nonce or PKCE verifier to validate; the code is bound to the client id and
 * redirect uri that were sent when the scratch org was requested.
 *
 * This is the same exchange the Salesforce CLI performs after `sf org create scratch`.
 */
export async function salesforceOauthExchangeScratchOrgAuthCode({
  clientId,
  clientSecret,
  loginUrl,
  redirectUri,
  authCode,
  fetchFn = fetch,
  dpop,
}: OauthCallbackParams & {
  authCode: string;
  fetchFn?: typeof fetch;
  /**
   * Signs the exchange so the tokens come back bound to this key. The code was issued without a `dpop_jkt`, so any key
   * can be used, and a refused attempt (no proof, or a proof that needs a nonce) does not spend the code.
   */
  dpop?: DpopSigner;
}) {
  const { authServer } = getSalesforceAuthClientAndServer({ clientId, clientSecret, loginUrl });

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: authCode,
    client_id: clientId,
    redirect_uri: redirectUri,
  });
  if (clientSecret) {
    body.set('client_secret', clientSecret);
  }

  const tokenEndpoint = authServer.token_endpoint as string;
  const requestTokens = async () => {
    const response = await fetchFn(tokenEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        ...(dpop ? { DPoP: await dpop.createProof({ method: 'POST', url: tokenEndpoint }) } : {}),
      },
      body,
      // The login url is taken from a Salesforce record, never follow it anywhere else
      redirect: 'error',
      signal: AbortSignal.timeout(SCRATCH_ORG_TOKEN_REQUEST_TIMEOUT_MS),
    });
    const dpopNonce = response.headers.get('dpop-nonce');
    if (dpop && dpopNonce) {
      dpop.setNonce(dpopNonce);
    }
    return { response, responseBody: (await response.json().catch(() => null)) as unknown };
  };

  let response: Response;
  let responseBody: unknown;
  try {
    ({ response, responseBody } = await requestTokens());
    // Salesforce refuses the first proof to hand out the nonce it wants in the next one
    if (dpop && response.status === 400 && (responseBody as { error?: unknown } | null)?.error === 'use_dpop_nonce') {
      ({ response, responseBody } = await requestTokens());
    }
  } catch (ex) {
    throw new ScratchOrgAuthCodeExchangeError(ex instanceof Error ? ex.message : 'Unable to reach Salesforce', true);
  }

  if (!response.ok) {
    const { error, error_description } = z
      .object({ error: z.string().optional(), error_description: z.string().optional() })
      .catch({})
      .parse(responseBody);
    throw new ScratchOrgAuthCodeExchangeError(
      error_description || error || `Salesforce rejected the authorization code (${response.status})`,
      // A My Domain that is still being provisioned can answer from the edge before the org does
      response.status >= 500,
      error,
    );
  }

  const tokenResponse = ScratchOrgTokenResponseSchema.safeParse(responseBody);
  if (!tokenResponse.success) {
    throw new ScratchOrgAuthCodeExchangeError('Salesforce returned an unexpected response to the token request', false);
  }
  const { access_token, refresh_token, token_type, instance_url, id } = tokenResponse.data;
  const [userId, organizationId] = new URL(id).pathname.split('/').filter(Boolean).reverse();
  if (!userId || !organizationId) {
    throw new ScratchOrgAuthCodeExchangeError('The token response did not identify the scratch org user', false);
  }

  return {
    access_token,
    refresh_token,
    instanceUrl: instance_url,
    userId,
    organizationId,
    isDpopBound: token_type?.toLowerCase() === 'dpop',
  };
}
