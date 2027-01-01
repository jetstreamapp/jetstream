/**
 * Runs https://github.com/ssojet/mock-idp in Docker and creates Jetstream teams that log in through it,
 * so SSO can be tested without a real identity provider. Safe to run again, e.g. after a database reset.
 *
 * Usage:
 *   pnpm sso:mock-idp
 *   pnpm sso:mock-idp --idp-url https://<name>.trycloudflare.com   # IdP reachable from the internet
 *
 * The database, server URL and SSO secret come from `.env`; set them in the shell to target another
 * environment, which also needs `--allow-remote-db`.
 *
 * WARNING: the mock IdP lets anyone who can open it sign in as any of its users without a password.
 * Only expose it publicly for as long as you are testing.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { encryptSecret } from '../libs/auth/server/src/lib/sso-crypto.util';
import { PrismaClient } from '../libs/prisma/src/lib/generated/prisma/client';

// Third-party image, pinned by digest so that what runs here and in CI cannot change underneath us
const IMAGE = 'ghcr.io/ssojet/mock-idp:0.1.0@sha256:8226a53ca790e9d47a915182e50234afe4762d1d1de6b80093e01b623a3f4233';
const CONTAINER = 'jetstream-mock-idp';
const PORT = 7070;
const LOCAL_API = `http://127.0.0.1:${PORT}`;

const SAML_CLAIMS = 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/';
const SIMPLE_MAPPING = { email: 'email', firstName: 'firstName', lastName: 'lastName' };

// Team ids are fixed so that the service provider URLs registered on the IdP stay the same across database resets
const TEAMS = [
  {
    teamId: '55000000-0000-4000-8000-000000000001',
    name: 'SSO Dev - Okta SAML',
    provider: 'okta',
    protocol: 'SAML',
    domain: 'okta.sso.example',
    attributeMapping: SIMPLE_MAPPING,
  },
  {
    teamId: '55000000-0000-4000-8000-000000000002',
    name: 'SSO Dev - Entra SAML',
    provider: 'entra',
    protocol: 'SAML',
    domain: 'entra.sso.example',
    attributeMapping: {
      email: `${SAML_CLAIMS}emailaddress`,
      firstName: `${SAML_CLAIMS}givenname`,
      lastName: `${SAML_CLAIMS}surname`,
    },
  },
  {
    // Google sends no attributes until an admin maps them, so the email comes from the NameID
    teamId: '55000000-0000-4000-8000-000000000003',
    name: 'SSO Dev - Google SAML',
    provider: 'google',
    protocol: 'SAML',
    domain: 'google.sso.example',
    attributeMapping: SIMPLE_MAPPING,
  },
  {
    teamId: '55000000-0000-4000-8000-000000000004',
    name: 'SSO Dev - Okta OIDC',
    provider: 'okta',
    protocol: 'OIDC',
    domain: 'oidc.sso.example',
    attributeMapping: { email: 'email', firstName: 'given_name', lastName: 'family_name' },
  },
] as const;

type TeamDefinition = (typeof TEAMS)[number];

interface IdpEndpoints {
  certificatePem: string;
  oidc: { issuer: string; authorize: string; token: string; userinfo: string; jwks: string; logout: string };
  apps: { id: string; idpEntityId: string; ssoUrl: string; idpInitiatedUrl: string; clientId: string; clientSecret: string }[];
}

const { values: args } = parseArgs({
  options: {
    'idp-url': { type: 'string', default: LOCAL_API },
    'allow-remote-db': { type: 'boolean', default: false },
  },
});

function requireEnv(name: string, value = process.env[name]) {
  if (!value) {
    throw new Error(`${name} is not set`);
  }
  return value;
}

const databaseUrl = requireEnv('JETSTREAM_POSTGRES_DBURI');
const serverUrl = requireEnv('JETSTREAM_SERVER_URL', process.env.NX_PUBLIC_SERVER_URL || process.env.JETSTREAM_SERVER_URL);
const entityIdPrefix = requireEnv('JETSTREAM_SAML_SP_ENTITY_ID_PREFIX');
const acsPathPrefix = process.env.JETSTREAM_SAML_ACS_PATH_PREFIX || '/api/auth/sso/saml';

const idpUrl = args['idp-url'].replace(/\/$/, '');
const isPublicIdp = !['localhost', '127.0.0.1'].includes(new URL(idpUrl).hostname);
// The API hands out client secrets and signed responses, so it is never left open on a public IdP
const apiToken = isPublicIdp ? randomBytes(24).toString('hex') : '';

if (!args['allow-remote-db'] && !['localhost', '127.0.0.1'].includes(new URL(databaseUrl).hostname)) {
  throw new Error(`The database is not local (${new URL(databaseUrl).hostname}). Pass --allow-remote-db to write to it.`);
}

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });

async function idpApi<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${LOCAL_API}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(apiToken ? { Authorization: `Bearer ${apiToken}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    throw new Error(`mock-idp ${method} ${path} failed (${response.status}): ${await response.text()}`);
  }
  return (await response.json()) as T;
}

/** The container is recreated so that its settings match this run; its signing keys persist in the volume */
async function startMockIdp() {
  try {
    execFileSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' });
  } catch {
    // There was no container to remove
  }

  const runArgs = [
    'run -d --restart unless-stopped',
    `--name ${CONTAINER}`,
    `-p 127.0.0.1:${PORT}:${PORT}`,
    `-v ${CONTAINER}-data:/data`,
    `-e MOCKIDP_BASE_URL=${idpUrl}`,
    `-e MOCKIDP_API_TOKEN=${apiToken}`,
    IMAGE,
  ].flatMap((option) => option.split(' '));

  execFileSync('docker', runArgs, { stdio: ['ignore', 'ignore', 'inherit'] });

  for (let i = 0; i < 50; i++) {
    try {
      await idpApi('GET', '/info');
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw new Error(`mock-idp did not start, see: docker logs ${CONTAINER}`);
}

/** Creates or updates the IdP tenant and its Jetstream app, and returns what Jetstream needs to know about them */
async function configureIdp({ teamId, name, provider, protocol, domain }: TeamDefinition) {
  const tenantId = `jetstream-${provider}-${protocol.toLowerCase()}`;
  const tenants = await idpApi<{ id: string }[]>('GET', '/tenants');
  if (!tenants.some(({ id }) => id === tenantId)) {
    await idpApi('POST', '/tenants', { id: tenantId, name, provider, domain });
  }

  const app = {
    name: 'Jetstream',
    type: protocol.toLowerCase(),
    ...(protocol === 'SAML'
      ? { entityId: `${entityIdPrefix}:${teamId}`, acsUrl: `${serverUrl}${acsPathPrefix}/${teamId}/acs` }
      : { redirectUris: [`${serverUrl}/api/auth/sso/oidc/${teamId}/callback`] }),
  };
  const { apps } = await idpApi<{ apps: { id: string }[] }>('GET', `/tenants/${tenantId}`);
  if (apps.some(({ id }) => id === 'jetstream')) {
    await idpApi('PATCH', `/tenants/${tenantId}/apps/jetstream`, app);
  } else {
    await idpApi('POST', `/tenants/${tenantId}/apps`, app);
  }

  const endpoints = await idpApi<IdpEndpoints>('GET', `/tenants/${tenantId}/endpoints`);
  const idpApp = endpoints.apps.find(({ id }) => id === 'jetstream');
  if (!idpApp) {
    throw new Error(`The Jetstream app is missing from the IdP tenant ${tenantId}`);
  }
  return { ...endpoints, app: idpApp };
}

/** The IdP's `alice` is the team admin, so that logging in as her lands on an existing account */
async function upsertAdmin({ teamId, domain }: TeamDefinition) {
  const email = `alice@${domain}`;
  const existingUser = await prisma.user.findFirst({ where: { email }, select: { id: true, teamMembership: true } });

  if (existingUser?.teamMembership && existingUser.teamMembership.teamId !== teamId) {
    throw new Error(`${email} already belongs to another team`);
  }

  const { id: userId } =
    existingUser ??
    (await prisma.user.create({
      data: {
        email,
        name: 'Alice Anderson',
        emailVerified: true,
        preferences: { create: { skipFrontdoorLogin: false } },
      },
      select: { id: true },
    }));

  await prisma.teamMember.upsert({
    where: { userId },
    create: { teamId, userId, role: 'ADMIN', status: 'ACTIVE' },
    update: { role: 'ADMIN', status: 'ACTIVE' },
  });
  return userId;
}

async function upsertTeam(team: TeamDefinition, idp: Awaited<ReturnType<typeof configureIdp>>) {
  const { teamId, name, protocol, domain, attributeMapping } = team;

  // Manual billing with no billing account means no seat limit, so any IdP user can be provisioned on first login
  const teamData = { name, status: 'ACTIVE', billingStatus: 'MANUAL' };
  await prisma.team.upsert({ where: { id: teamId }, create: { id: teamId, ...teamData }, update: teamData });

  const entitlements = { chromeExtension: true, googleDrive: true, recordSync: true, desktop: true };
  await prisma.teamEntitlement.upsert({ where: { teamId }, create: { teamId, ...entitlements }, update: entitlements });

  await upsertAdmin(team);

  const verification = { teamId, status: 'VERIFIED', verificationCode: 'mock-idp', verifiedAt: new Date() };
  await prisma.domainVerification.upsert({ where: { domain }, create: { domain, ...verification }, update: verification });

  const loginConfig = {
    domains: [domain],
    requireMfa: false,
    ssoProvider: protocol,
    ssoEnabled: true,
    ssoJitProvisioningEnabled: true,
  };
  const { id: loginConfigId } = await prisma.loginConfiguration.upsert({
    where: { teamId },
    create: { teamId, ...loginConfig },
    update: loginConfig,
    select: { id: true },
  });

  if (protocol === 'SAML') {
    const samlConfig = {
      entityId: `${entityIdPrefix}:${teamId}`,
      acsUrl: `${serverUrl}${acsPathPrefix}/${teamId}/acs`,
      idpEntityId: idp.app.idpEntityId,
      idpSsoUrl: idp.app.ssoUrl,
      idpCertificate: idp.certificatePem,
      attributeMapping,
    };
    await prisma.samlConfiguration.upsert({
      where: { loginConfigId },
      create: { loginConfigId, ...samlConfig },
      update: samlConfig,
    });
  } else {
    const oidcConfig = {
      issuer: idp.oidc.issuer,
      clientId: idp.app.clientId,
      clientSecret: encryptSecret(idp.app.clientSecret),
      authorizationEndpoint: idp.oidc.authorize,
      tokenEndpoint: idp.oidc.token,
      userinfoEndpoint: idp.oidc.userinfo,
      jwksUri: idp.oidc.jwks,
      endSessionEndpoint: idp.oidc.logout,
      attributeMapping,
    };
    await prisma.oidcConfiguration.upsert({
      where: { loginConfigId },
      create: { loginConfigId, ...oidcConfig },
      update: oidcConfig,
    });
  }
}

async function main() {
  await startMockIdp();

  for (const team of TEAMS) {
    const idp = await configureIdp(team);
    await upsertTeam(team, idp);
    console.log(`\n${team.name}\n  Login page email: alice@${team.domain} (admin), bob@${team.domain} (new member)`);
    if (team.protocol === 'SAML') {
      console.log(`  IdP tile:         ${idp.app.idpInitiatedUrl}`);
    }
  }

  console.log(`\nLogin page:    ${serverUrl}/auth/login/\nIdP dashboard: ${idpUrl}/`);
  if (isPublicIdp) {
    console.log(`IdP API token: ${apiToken}`);
    console.log(`\nAnyone who reaches ${idpUrl} can log in to these teams. Stop it when done: docker rm -f ${CONTAINER}`);
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
