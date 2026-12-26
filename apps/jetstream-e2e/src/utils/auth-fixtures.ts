import { prisma } from '@jetstream/api-config';
import { CURRENT_TOS_VERSION, encryptSecret, resolveSamlIdentifiers } from '@jetstream/auth/server';
import { escapeLikePattern, userCreateData } from '@jetstream/prisma';
import { randomUUID } from 'crypto';
import 'dotenv/config';
import { idpEntityId } from './saml-test-utils';

export interface SsoFixture {
  teamId: string;
  loginConfigId: string;
  userId?: string;
  email: string;
  password?: string;
  domain: string;
}

export interface SsoFixtureOptions {
  ssoEnabled?: boolean;
  ssoProvider?: 'SAML' | 'OIDC';
  domainStatus?: 'VERIFIED' | 'PENDING';
  seedUser?: boolean;
  addTeamMember?: boolean;
  ssoRequireMfa?: boolean;
  /** Non-SSO providers the team permits */
  allowedProviders?: ('credentials' | 'google' | 'salesforce')[];
  /** When false, team members cannot sign in with anything other than SSO */
  ssoBypassEnabled?: boolean;
  /** Roles permitted to sign in without SSO while `ssoBypassEnabled` is true */
  ssoBypassEnabledRoles?: string[];
  oidcIssuer?: string;
  oidcClientId?: string;
  oidcClientSecret?: string;
  samlIdpCertificate?: string;
  samlIdpPrivateKey?: string;
}

export async function createSsoFixture(options: SsoFixtureOptions = {}): Promise<SsoFixture> {
  const {
    ssoEnabled = true,
    ssoProvider = 'SAML',
    domainStatus = 'VERIFIED',
    seedUser = true,
    addTeamMember = true,
    ssoRequireMfa = false,
    allowedProviders = ['credentials', 'google', 'salesforce'],
    ssoBypassEnabled = true,
    ssoBypassEnabledRoles = ['ADMIN'],
    oidcIssuer = 'http://localhost:5555',
    oidcClientId = 'client-id',
    oidcClientSecret = 'client-secret',
    samlIdpCertificate,
  } = options;

  const domain = `example-${randomUUID().slice(0, 8)}.test`;
  const email = `user@${domain}`;
  const password = 'Password123!';

  let userId: string | undefined;
  if (seedUser) {
    const userData = userCreateData({
      email,
      password: await hash(password),
      emailVerified: true,
      tosAcceptedVersion: CURRENT_TOS_VERSION,
      name: 'Test User',
      preferences: (preferences) => preferences.create({ skipFrontdoorLogin: false }),
      entitlements: (entitlements) =>
        entitlements.create({ chromeExtension: false, recordSync: false, googleDrive: false, desktop: false, salesforceCanvas: false }),
      identities: (identities) =>
        identities.create([
          {
            type: 'credentials',
            provider: 'credentials',
            providerAccountId: email,
            email,
            emailVerified: true,
            username: email,
            name: 'Test User',
            isPrimary: true,
          },
        ]),
      authFactors: (authFactors) => authFactors.create([{ type: '2fa-email', enabled: true }]),
    });
    const user = await prisma.orm.public.User.create(userData);
    userId = user.id;
  }

  const teamMemberUserId = addTeamMember ? userId : undefined;
  const team = await prisma.orm.public.Team.include('loginConfig').create({
    name: `SSO Team ${randomUUID().slice(0, 6)}`,
    members: teamMemberUserId ? (members) => members.create([{ userId: teamMemberUserId, role: 'ADMIN', status: 'ACTIVE' }]) : undefined,
    loginConfig: (loginConfig) =>
      loginConfig.create({
        allowedMfaMethods: ['otp', 'email'],
        allowedProviders,
        allowIdentityLinking: true,
        requireMfa: false,
        ssoProvider,
        ssoEnabled,
        ssoRequireMfa,
        ssoBypassEnabled,
        ssoBypassEnabledRoles,
        ssoJitProvisioningEnabled: true,
        domains: domainStatus === 'VERIFIED' ? [domain] : [],
      }),
  });
  const loginConfigId = team.loginConfig!.id;

  await prisma.orm.public.DomainVerification.create({
    domain,
    teamId: team.id,
    status: domainStatus,
    verificationCode: `jetstream-verification=${randomUUID()}`,
    verifiedAt: domainStatus === 'VERIFIED' ? new Date() : null,
  });

  if (ssoProvider === 'SAML') {
    const { acsUrl, spEntityId: entityId } = resolveSamlIdentifiers(team.id);

    await prisma.orm.public.SamlConfiguration.create({
      loginConfigId,
      name: 'Test SAML',
      entityId,
      acsUrl,
      idpEntityId,
      idpSsoUrl: 'https://idp.test/sso',
      idpCertificate: samlIdpCertificate || 'MIIBFAKECERT',
      idpMetadataXml: '<EntityDescriptor/>',
      wantAssertionsSigned: true,
      nameIdFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
      attributeMapping: {
        email: 'email',
        userName: 'email',
        firstName: 'firstName',
        lastName: 'lastName',
      },
    });
  } else {
    await prisma.orm.public.OidcConfiguration.create({
      loginConfigId,
      name: 'Test OIDC',
      issuer: oidcIssuer,
      clientId: oidcClientId,
      clientSecret: encryptSecret(oidcClientSecret),
      authorizationEndpoint: `${oidcIssuer}/auth`,
      tokenEndpoint: `${oidcIssuer}/token`,
      userinfoEndpoint: `${oidcIssuer}/userinfo`,
      jwksUri: `${oidcIssuer}/jwks`,
      scopes: ['openid', 'email', 'profile'],
      attributeMapping: {
        email: 'email',
        firstName: 'given_name',
        lastName: 'family_name',
        userName: 'preferred_username',
        role: 'role',
      },
    });
  }

  return {
    teamId: team.id,
    loginConfigId,
    userId,
    email,
    password,
    domain,
  };
}

export async function cleanupSsoFixture(fixture?: SsoFixture) {
  if (!fixture) return;
  const { teamId, domain } = fixture;

  await prisma.orm.public.DomainVerification.where({ domain })
    .deleteAndCount()
    .catch(() => {});
  // Cascades to the login configuration and its SSO configuration
  await prisma.orm.public.Team.where({ id: teamId })
    .deleteAndCount()
    .catch(() => {});
  await prisma.orm.public.User.where((user) => user.email.like(`%@${escapeLikePattern(domain)}`))
    .deleteAndCount()
    .catch(() => {});
}

export async function countTeamMembers(filter: { teamId: string; userId?: string }): Promise<number> {
  const { teamId, userId } = filter;
  const { total } = await prisma.orm.public.TeamMember.where({ teamId })
    // Prisma refuses a filter whose value is undefined
    .with((query) => userId !== undefined && query.where({ userId }))
    .aggregate((aggregate) => ({ total: aggregate.count() }));
  return total;
}

async function hash(password: string): Promise<string> {
  // bcryptjs to stay in JS for the test runner
  const bcrypt = await import('bcryptjs');
  return bcrypt.hash(password, 10);
}
