import { prisma } from '@jetstream/api-config';
import { LoginConfiguration, SessionData } from '@jetstream/auth/types';
import { requireRow } from '@jetstream/prisma';
import { TeamBillingStatusSchema, TeamMemberRole, TeamMemberRoleSchema, TeamMemberStatus, TeamMemberStatusSchema } from '@jetstream/types';
import { Browser, BrowserContext, Page } from '@playwright/test';
import { or } from '@prisma/orm-postgres/orm-client';
import { randomBytes } from 'crypto';
import { styleText } from 'util';
import { AuthenticationPage } from './pageObjectModels/AuthenticationPage.model';

const DAY_MS = 24 * 60 * 60 * 1000;

async function findUserId(email: string) {
  const { id } = await prisma.orm.public.User.where({ email }).select('id').firstOrThrow();
  return id;
}

type Team = Awaited<ReturnType<TeamCreationUtils['createTeam']>>;
type TeamMember = Awaited<ReturnType<TeamCreationUtils['createTeam']>>['members'][number];
interface UserWithTeamMember {
  userId: string;
  user: { name: string; email: string; password: string };
  teamMembership: TeamMember;
  otpSecret?: string;
}

interface UserWithTeamMemberAndBrowserContext extends UserWithTeamMember {
  context: BrowserContext;
}

/**
 * Billing shape for a test team. Stripe is not available in E2E, so purchased seats are written
 * straight to the billing account and the server derives the seat summary from the database.
 */
export interface TeamBillingOptions {
  manualBilling?: boolean;
  /** Purchased seats (the enforced cap); null or undefined leaves the team unlimited */
  licenseCountLimit?: number | null;
}

export class TeamCreationUtils {
  // used for debugging if something goes wrong during setup
  users: { email: string; name: string; password: string }[] = [];
  // Store data as soon as we know about it so that we can cleanup even if there is a partial failure
  userEmails: string[] = [];
  userIds: string[] = [];
  teamIds: string[] = [];

  team: Team;
  adminUser: UserWithTeamMember;
  // EMAIL + PASSWORD, MEMBER
  member1: UserWithTeamMemberAndBrowserContext;
  // EMAIL + PASSWORD + OTP + GOOGLE + SALESFORCE, MEMBER
  member2: UserWithTeamMemberAndBrowserContext;
  // EMAIL + PASSWORD + OTP + GOOGLE, BILLING
  member3: UserWithTeamMemberAndBrowserContext;

  get members() {
    return [this.member1, this.member2, this.member3] as const;
  }

  /**
   * Create Team With Admin User But No Other Members
   */
  async createTestTeamWithoutMembers({ page, billing }: { page: Page; billing?: TeamBillingOptions }) {
    const adminUser = await (async () => {
      const authPage = new AuthenticationPage(page);
      const user = await authPage.signUpAndVerifyEmail();
      const otpSecret = await authPage.enrollInOtpForLoggedInUser(user.password);
      return { user, otpSecret };
    })();

    this.users.push(adminUser.user);
    this.userEmails.push(adminUser.user.email);

    this.team = await this.createTeam({
      email: adminUser.user.email,
      manualBilling: billing?.manualBilling,
      licenseCountLimit: billing?.licenseCountLimit,
      members: [],
    });
    const team = this.team;
    this.adminUser = {
      ...adminUser,
      userId: team.members.find(({ user }) => adminUser.user.email === user.email)!.userId,
      teamMembership: team.members.find(({ user }) => adminUser.user.email === user.email)!,
    };
    this.teamIds.push(team.id);
    team.members.forEach(({ userId }) => this.userIds.push(userId));

    await page.reload(); // Ensure updated session is obtained for admin user
  }

  /**
   * Create Team With Admin Users and 3 additional users (MEMBER, MEMBER, BILLING)
   */
  async createTestTeamAndUsers({ browser, page, billing }: { browser: Browser; page: Page; billing?: TeamBillingOptions }) {
    // Isolated context to allow additional member logins
    const [adminUser, user1, user2, user3] = await Promise.all([
      (async () => {
        const authPage = new AuthenticationPage(page);
        const user = await authPage.signUpAndVerifyEmail();
        const otpSecret = await authPage.enrollInOtpForLoggedInUser(user.password);
        return { user, otpSecret };
      })(),
      browser.newContext({ storageState: { cookies: [], origins: [] } }).then((context) => {
        return context.newPage().then(async (page) => {
          const authPage = new AuthenticationPage(page);
          await page.goto('/');
          const user = await authPage.signUpAndVerifyEmail();
          await page.close();
          return { user, context };
        });
      }),
      browser.newContext({ storageState: { cookies: [], origins: [] } }).then((context) => {
        return context.newPage().then(async (page) => {
          const authPage = new AuthenticationPage(page);
          await page.goto('/');
          const user = await authPage.signUpAndVerifyEmail();
          const otpSecret = await authPage.enrollInOtpForLoggedInUser(user.password);
          await page.close();
          return { user, context, otpSecret };
        });
      }),
      browser.newContext({ storageState: { cookies: [], origins: [] } }).then((context) => {
        return context.newPage().then(async (page) => {
          const authPage = new AuthenticationPage(page);
          await page.goto('/');
          const user = await authPage.signUpAndVerifyEmail();
          const otpSecret = await authPage.enrollInOtpForLoggedInUser(user.password);
          await page.close();
          return { user, context, otpSecret };
        });
      }),
    ]);

    this.users.push(adminUser.user, user1.user, user2.user, user3.user);
    this.userEmails.push(adminUser.user.email, user1.user.email, user2.user.email, user3.user.email);

    this.team = await this.createTeam({
      email: adminUser.user.email,
      manualBilling: billing?.manualBilling,
      licenseCountLimit: billing?.licenseCountLimit,
      members: [
        {
          userId: await findUserId(user1.user.email),
          role: TeamMemberRoleSchema.enum.MEMBER,
          status: TeamMemberStatusSchema.enum.ACTIVE,
        },
        {
          userId: await findUserId(user2.user.email),
          role: TeamMemberRoleSchema.enum.MEMBER,
          status: TeamMemberStatusSchema.enum.ACTIVE,
        },
        {
          userId: await findUserId(user3.user.email),
          role: TeamMemberRoleSchema.enum.BILLING,
          status: TeamMemberStatusSchema.enum.ACTIVE,
        },
      ],
    });
    const team = this.team;
    this.adminUser = {
      ...adminUser,
      userId: team.members.find(({ user }) => adminUser.user.email === user.email)!.userId,
      teamMembership: team.members.find(({ user }) => adminUser.user.email === user.email)!,
    };
    this.teamIds.push(team.id);
    team.members.forEach(({ userId }) => this.userIds.push(userId));

    // Create auth identities for user2
    const adminUserId = team.members.find(({ user }) => adminUser.user.email === user.email)!.userId;
    const user2Id = team.members.find(({ user }) => user2.user.email === user.email)!.userId;
    const user3Id = team.members.find(({ user }) => user3.user.email === user.email)!.userId;
    await prisma.orm.public.AuthIdentity.createAndCount([
      {
        name: adminUser.user.name,
        email: adminUser.user.email,
        username: adminUser.user.email,
        givenName: 'Test',
        familyName: 'Test',
        provider: 'google',
        type: 'oauth',
        isPrimary: false,
        providerAccountId: randomBytes(11).toString('hex'),
        userId: adminUserId,
      },
      {
        name: user2.user.name,
        email: user2.user.email,
        username: user2.user.email,
        givenName: 'Test',
        familyName: 'Test',
        provider: 'google',
        type: 'oauth',
        isPrimary: false,
        providerAccountId: randomBytes(11).toString('hex'),
        userId: user2Id,
      },
      {
        name: user2.user.name,
        email: user2.user.email,
        username: user2.user.email,
        givenName: 'Test',
        familyName: 'Test',
        provider: 'salesforce',
        type: 'oauth',
        isPrimary: false,
        providerAccountId: `https://login.salesforce.com/id/00D50000000O712EAC/0056${randomBytes(7).toString('hex').toUpperCase()}`,
        userId: user2Id,
      },
      {
        name: user3.user.name,
        email: user3.user.email,
        username: user3.user.email,
        givenName: 'Test',
        familyName: 'Test',
        provider: 'google',
        type: 'oauth',
        isPrimary: false,
        providerAccountId: randomBytes(11).toString('hex'),
        userId: user3Id,
      },
    ]);

    // Update user2 session to show up is if the user logged in via Google so we can test login configuration correctly
    const user2Session = await prisma.orm.public.sessions.where({ userId: user2Id }).first();
    if (user2Session) {
      const session = user2Session.sess as unknown as SessionData;
      session.provider = 'google';
      requireRow(await prisma.orm.public.sessions.where({ sid: user2Session.sid }).updateFirst({ sess: session as any }));
    }

    await page.reload(); // Ensure updated session is obtained for admin user

    this.member1 = {
      ...user1,
      userId: team.members.find(({ user }) => user1.user.email === user.email)!.userId,
      teamMembership: team.members.find(({ user }) => user1.user.email === user.email)!,
    };
    this.member2 = {
      ...user2,
      userId: team.members.find(({ user }) => user2.user.email === user.email)!.userId,
      teamMembership: team.members.find(({ user }) => user2.user.email === user.email)!,
    };
    this.member3 = {
      ...user3,
      userId: team.members.find(({ user }) => user3.user.email === user.email)!.userId,
      teamMembership: team.members.find(({ user }) => user3.user.email === user.email)!,
    };
  }

  /**
   * Set the purchased seats (and optionally a scheduled decrease) directly on the billing account.
   * The server computes the seat summary from these columns, so no Stripe interaction is needed.
   */
  async setSeats({
    purchased,
    pending = null,
    pendingEffectiveAt = null,
  }: {
    purchased: number | null;
    pending?: number | null;
    pendingEffectiveAt?: Date | null;
  }) {
    // updateAll because the table has no primary key, which updateFirst needs
    const [billingAccount] = await prisma.orm.public.TeamBillingAccount.where({ teamId: this.team.id }).updateAll({
      licenseCountLimit: purchased,
      pendingSeatQuantity: pending,
      pendingSeatEffectiveAt: pendingEffectiveAt,
    });
    return requireRow(billingAccount);
  }

  /**
   * Insert an invitation whose expiration has already passed. Expired invitations must not reserve a seat.
   */
  async createExpiredInvitation({ email, role }: { email: string; role: TeamMemberRole }) {
    const now = Date.now();
    return prisma.orm.public.TeamMemberInvitation.create({
      teamId: this.team.id,
      email,
      role,
      expiresAt: new Date(now - DAY_MS),
      lastSentAt: new Date(now - 15 * DAY_MS),
      createdById: this.adminUser.userId,
      updatedById: this.adminUser.userId,
    });
  }

  /**
   * Helper function to create team in DB
   */
  private async createTeam({
    email,
    members = [],
    loginConfiguration,
    manualBilling,
    licenseCountLimit,
  }: {
    email: string;
    members?: Array<{ userId: string; role: TeamMemberRole; status: TeamMemberStatus }>;
    loginConfiguration?: Partial<
      Pick<LoginConfiguration, 'allowedMfaMethods' | 'allowedProviders' | 'requireMfa' | 'allowIdentityLinking' | 'autoAddToTeam'>
    >;
    manualBilling?: boolean;
    licenseCountLimit?: number | null;
  }) {
    const user = await prisma.orm.public.User.where({ email }).select('id', 'name', 'email').firstOrThrow();
    const team = await prisma.orm.public.Team.select('id', 'name')
      .include('billingAccount')
      .include('loginConfig')
      .include('entitlements')
      .include('members', (teamMembers) =>
        teamMembers.select('teamId', 'userId', 'role', 'status').include('user', (memberUser) => memberUser.select('id', 'name', 'email')),
      )
      .create({
        name: `[PLAYWRIGHT] Test Team for ${user.email}`,
        billingStatus: TeamBillingStatusSchema.enum.ACTIVE,
        status: TeamMemberStatusSchema.enum.ACTIVE,
        createdById: user.id,
        updatedById: user.id,
        members: (teamMembers) =>
          teamMembers.create([
            {
              userId: user.id,
              role: TeamMemberRoleSchema.enum.ADMIN,
              status: TeamMemberStatusSchema.enum.ACTIVE,
              createdById: user.id,
              updatedById: user.id,
            },
            ...members.map(({ role, status, userId }) => ({ userId, role, status, createdById: user.id, updatedById: user.id })),
          ]),
        loginConfig: (loginConfig) =>
          loginConfig.create({
            allowedMfaMethods: loginConfiguration?.allowedMfaMethods
              ? (Array.from(loginConfiguration.allowedMfaMethods).map((value) => value.split('-')[1]) as any)
              : undefined,
            allowedProviders: loginConfiguration?.allowedProviders ? Array.from(loginConfiguration?.allowedProviders) : undefined,
            requireMfa: loginConfiguration?.requireMfa,
            allowIdentityLinking: loginConfiguration?.allowIdentityLinking,
            autoAddToTeam: loginConfiguration?.autoAddToTeam,
            createdById: user.id,
            updatedById: user.id,
          }),
        entitlements: (entitlements) =>
          entitlements.create({
            googleDrive: true,
            chromeExtension: true,
            desktop: true,
            recordSync: true,
            salesforceCanvas: true,
          }),
        billingAccount: (billingAccount) =>
          billingAccount.create({ customerId: `test_${randomBytes(7).toString('hex')}`, manualBilling, licenseCountLimit }),
      });

    // Add team membership to all existing sessions for all users
    for (const member of team.members) {
      const sessions = await prisma.orm.public.sessions.where({ userId: member.userId }).all();
      for (const session of sessions) {
        if (typeof session.sess === 'object' && !Array.isArray(session.sess) && session.sess !== null) {
          const sess = { ...session.sess, teamMembership: { role: member.role, status: member.status, teamId: team.id } };
          requireRow(await prisma.orm.public.sessions.where({ sid: session.sid }).updateFirst({ sess }));
        }
      }
    }

    // The relation is required, but the included type is nullable
    return { ...team, members: team.members.map((member) => ({ ...member, user: requireRow(member.user) })) };
  }

  // If data is not cleaned up, show information so that login can be performed and tested manually
  debug() {
    function printUser(user: UserWithTeamMember['user']) {
      console.info(styleText('blue', '\n\nUser Login Info'));
      console.info(styleText('green', 'Email:'), user.email);
      console.info(styleText('green', 'Password:'), user.password);
    }
    if (!this.team) {
      return;
    }
    console.log('TeamCreationUtils Debug Info:');
    if (this.team) {
      console.log('Team:', this.team.id, this.team.name);
    }
    this.users.forEach((user) => printUser(user));
  }

  async cleanup() {
    await prisma
      .transaction(async (tx) => [
        await tx.orm.public.Team.where((team) => team.id.in(this.teamIds)).deleteAndCount(),
        await tx.orm.public.User.where((user) => or(user.id.in(this.userIds), user.email.in(this.userEmails))).deleteAndCount(),
        await tx.orm.public.sessions.where((session) => session.userId.in(this.userIds)).deleteAndCount(),
      ])
      .catch((ex) => {
        console.error('Error during cleanup of teamSetup', ex);
      })
      .then((results) => {
        console.log('Cleanup of teamSetup complete', results);
      });
  }
}
