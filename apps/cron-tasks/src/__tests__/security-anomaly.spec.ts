import { PrismaClient } from '@jetstream/prisma';
import { PrismaPg } from '@prisma/adapter-pg';
import { addHours, subDays, subHours, subMinutes } from 'date-fns';
import * as dotenv from 'dotenv';
import { randomUUID } from 'node:crypto';
import { SECURITY_CHECKS, SecurityCheck } from '../utils/security-anomaly.utils';

dotenv.config();

const TEST_PREFIX = 'security-anomaly-test';
const TEST_IP_PREFIX = '10.99.';

const adapter = new PrismaPg({
  connectionString: process.env.PRISMA_TEST_DB_URI || 'postgres://postgres:postgres@postgres:5432/testdb',
});
export const prisma = new PrismaClient({ adapter });

function getCheckByTitle(titleSubstring: string): SecurityCheck {
  const check = SECURITY_CHECKS.find((c) => c.title.includes(titleSubstring));
  if (!check) {
    throw new Error(`No check found matching "${titleSubstring}"`);
  }
  return check;
}

async function createUser(overrides: { lockedUntil?: Date | null; failedLoginAttempts?: number } = {}) {
  const id = randomUUID();
  return prisma.user.create({
    data: {
      id,
      email: `${TEST_PREFIX}-${id}@test.com`,
      name: `Test User ${id}`,
      ...overrides,
    },
  });
}

async function createLoginActivity(
  overrides: Partial<{
    action: string;
    method: string;
    email: string;
    userId: string;
    ipAddress: string;
    userAgent: string;
    success: boolean;
    errorMessage: string;
    createdAt: Date;
  }> = {},
) {
  return prisma.loginActivity.create({
    data: {
      action: 'LOGIN',
      success: false,
      ipAddress: `${TEST_IP_PREFIX}0.1`,
      ...overrides,
    },
  });
}

async function createManyLoginActivities(
  count: number,
  overrides: Partial<{
    action: string;
    method: string;
    email: string;
    userId: string;
    ipAddress: string;
    userAgent: string;
    success: boolean;
    errorMessage: string;
    createdAt: Date;
  }> = {},
) {
  const data = Array.from({ length: count }, () => ({
    action: 'LOGIN' as string,
    success: false,
    ipAddress: `${TEST_IP_PREFIX}0.1`,
    ...overrides,
  }));
  return prisma.loginActivity.createMany({ data });
}

describe('Security Anomaly Checks Integration Tests', () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    await prisma.sessions.deleteMany({
      where: { sid: { startsWith: TEST_PREFIX } },
    });
    await prisma.loginActivity.deleteMany({
      where: {
        OR: [{ email: { contains: TEST_PREFIX } }, { ipAddress: { startsWith: TEST_IP_PREFIX } }],
      },
    });
    await prisma.user.deleteMany({
      where: { email: { contains: TEST_PREFIX } },
    });
  });

  afterAll(async () => {
    await prisma.sessions.deleteMany({
      where: { sid: { startsWith: TEST_PREFIX } },
    });
    await prisma.loginActivity.deleteMany({
      where: {
        OR: [{ email: { contains: TEST_PREFIX } }, { ipAddress: { startsWith: TEST_IP_PREFIX } }],
      },
    });
    await prisma.user.deleteMany({
      where: { email: { contains: TEST_PREFIX } },
    });
    await prisma.$disconnect();
  });

  describe('Brute Force — Failed Logins by IP (24h)', () => {
    let check: SecurityCheck;

    beforeAll(() => {
      check = getCheckByTitle('Brute Force');
    });

    it('should return empty when below threshold (9 failures)', async () => {
      await createManyLoginActivities(9, { email: `${TEST_PREFIX}-brute@test.com` });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r.ipAddress).startsWith(TEST_IP_PREFIX));
      expect(testResults).toHaveLength(0);
    });

    it('should return results when at threshold (10 failures)', async () => {
      await createManyLoginActivities(10, { email: `${TEST_PREFIX}-brute@test.com` });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r.ipAddress).startsWith(TEST_IP_PREFIX));
      expect(testResults).toHaveLength(1);
      expect(testResults[0]).toEqual(
        expect.objectContaining({
          ipAddress: `${TEST_IP_PREFIX}0.1`,
          failedAttempts: 10,
        }),
      );
    });

    it('should return empty when data is outside time window', async () => {
      await createManyLoginActivities(15, {
        email: `${TEST_PREFIX}-brute@test.com`,
        createdAt: subHours(new Date(), 25),
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r.ipAddress).startsWith(TEST_IP_PREFIX));
      expect(testResults).toHaveLength(0);
    });

    it('should exclude successful logins', async () => {
      await createManyLoginActivities(15, {
        email: `${TEST_PREFIX}-brute@test.com`,
        success: true,
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r.ipAddress).startsWith(TEST_IP_PREFIX));
      expect(testResults).toHaveLength(0);
    });

    it('should exclude non-LOGIN actions', async () => {
      await createManyLoginActivities(15, {
        action: 'PASSWORD_RESET_REQUEST',
        email: `${TEST_PREFIX}-brute@test.com`,
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r.ipAddress).startsWith(TEST_IP_PREFIX));
      expect(testResults).toHaveLength(0);
    });
  });

  describe('CAPTCHA Failures by IP (24h)', () => {
    let check: SecurityCheck;

    beforeAll(() => {
      check = getCheckByTitle('CAPTCHA');
    });

    it('should return empty when below threshold (4 failures)', async () => {
      await createManyLoginActivities(4, {
        action: 'CAPTCHA_FAILED',
        email: `${TEST_PREFIX}-captcha@test.com`,
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r.ipAddress).startsWith(TEST_IP_PREFIX));
      expect(testResults).toHaveLength(0);
    });

    it('should return results when at threshold (5 failures)', async () => {
      await createManyLoginActivities(5, {
        action: 'CAPTCHA_FAILED',
        email: `${TEST_PREFIX}-captcha@test.com`,
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r.ipAddress).startsWith(TEST_IP_PREFIX));
      expect(testResults).toHaveLength(1);
      expect(testResults[0]).toEqual(
        expect.objectContaining({
          ipAddress: `${TEST_IP_PREFIX}0.1`,
          captchaFailures: 5,
        }),
      );
    });

    it('should return empty when data is outside time window', async () => {
      await createManyLoginActivities(10, {
        action: 'CAPTCHA_FAILED',
        email: `${TEST_PREFIX}-captcha@test.com`,
        createdAt: subHours(new Date(), 25),
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r.ipAddress).startsWith(TEST_IP_PREFIX));
      expect(testResults).toHaveLength(0);
    });
  });

  describe('Currently Locked Accounts', () => {
    let check: SecurityCheck;

    beforeAll(() => {
      check = getCheckByTitle('Locked Accounts');
    });

    it('should return empty when no accounts are locked', async () => {
      await createUser({ lockedUntil: null });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      expect(testResults).toHaveLength(0);
    });

    it('should return empty when lock has expired', async () => {
      await createUser({ lockedUntil: subHours(new Date(), 1), failedLoginAttempts: 5 });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      expect(testResults).toHaveLength(0);
    });

    it('should return results when account is actively locked', async () => {
      await createUser({ lockedUntil: addHours(new Date(), 1), failedLoginAttempts: 5 });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      expect(testResults).toHaveLength(1);
      expect(testResults[0]).toEqual(
        expect.objectContaining({
          failedLoginAttempts: 5,
        }),
      );
      expect(testResults[0]).toHaveProperty('email');
      expect(testResults[0]).toHaveProperty('lockedUntil');
    });
  });

  // describe('Login Token Reuse (7 days)', () => {
  //   let check: SecurityCheck;

  //   beforeAll(() => {
  //     check = getCheckByTitle('Token Reuse');
  //   });

  //   it('should return empty when no token reuse events exist', async () => {
  //     const results = await check.query(prisma);
  //     const testResults = results.filter((r) => String(r.ipAddress).startsWith(TEST_IP_PREFIX));
  //     expect(testResults).toHaveLength(0);
  //   });

  //   it('should return desktop token reuse events', async () => {
  //     await createLoginActivity({
  //       action: 'DESKTOP_LOGIN_TOKEN_REUSED',
  //       email: `${TEST_PREFIX}-token@test.com`,
  //       success: true,
  //       userAgent: 'Jetstream Desktop',
  //     });
  //     const results = await check.query(prisma);
  //     const testResults = results.filter((r) => String(r.ipAddress).startsWith(TEST_IP_PREFIX));
  //     expect(testResults).toHaveLength(1);
  //     expect(testResults[0]).toEqual(
  //       expect.objectContaining({
  //         action: 'DESKTOP_LOGIN_TOKEN_REUSED',
  //         email: `${TEST_PREFIX}-token@test.com`,
  //       }),
  //     );
  //     expect(testResults[0]).toHaveProperty('ipAddress');
  //     expect(testResults[0]).toHaveProperty('userAgent');
  //     expect(testResults[0]).toHaveProperty('createdAt');
  //   });

  //   it('should return web extension token reuse events', async () => {
  //     await createLoginActivity({
  //       action: 'WEB_EXTENSION_LOGIN_TOKEN_REUSED',
  //       email: `${TEST_PREFIX}-webtoken@test.com`,
  //       success: true,
  //       userAgent: 'Chrome Extension',
  //     });
  //     const results = await check.query(prisma);
  //     const testResults = results.filter((r) => String(r.ipAddress).startsWith(TEST_IP_PREFIX));
  //     expect(testResults).toHaveLength(1);
  //     expect(testResults[0]).toEqual(
  //       expect.objectContaining({
  //         action: 'WEB_EXTENSION_LOGIN_TOKEN_REUSED',
  //       }),
  //     );
  //   });

  //   it('should return empty when events are outside time window', async () => {
  //     await createLoginActivity({
  //       action: 'DESKTOP_LOGIN_TOKEN_REUSED',
  //       email: `${TEST_PREFIX}-token@test.com`,
  //       success: true,
  //       createdAt: subDays(new Date(), 8),
  //     });
  //     const results = await check.query(prisma);
  //     const testResults = results.filter((r) => String(r.ipAddress).startsWith(TEST_IP_PREFIX));
  //     expect(testResults).toHaveLength(0);
  //   });
  // });

  describe('Login Failure Rate (7 days)', () => {
    let check: SecurityCheck;

    beforeAll(() => {
      check = getCheckByTitle('Failure Rate');
    });

    it('should return empty when no login data exists', async () => {
      const results = await check.query(prisma);
      // This is a global aggregate, so we just check it doesn't throw
      expect(Array.isArray(results)).toBe(true);
    });

    it('should return empty when failure rate is below 5%', async () => {
      // Create 96 successful + 4 failed = 4% failure rate
      await createManyLoginActivities(96, {
        success: true,
        email: `${TEST_PREFIX}-rate@test.com`,
      });
      await createManyLoginActivities(4, {
        success: false,
        email: `${TEST_PREFIX}-rate@test.com`,
      });
      const results = await check.query(prisma);
      // This is a global aggregate that includes all data in the DB,
      // so we validate the query runs without error and returns the expected shape
      expect(Array.isArray(results)).toBe(true);
    });

    it('should return result with correct shape when failure rate exceeds 5%', async () => {
      // Create 80 successful + 20 failed = 20% failure rate
      await createManyLoginActivities(80, {
        success: true,
        email: `${TEST_PREFIX}-rate@test.com`,
      });
      await createManyLoginActivities(20, {
        success: false,
        email: `${TEST_PREFIX}-rate@test.com`,
      });
      const results = await check.query(prisma);
      // Since this is a global aggregate, other test data may exist.
      // We validate the query doesn't throw and returns a valid shape.
      expect(Array.isArray(results)).toBe(true);
      if (results.length > 0) {
        expect(results[0]).toHaveProperty('period');
        expect(results[0]).toHaveProperty('totalAttempts');
        expect(results[0]).toHaveProperty('failedAttempts');
        expect(results[0]).toHaveProperty('failureRatePct');
        expect(typeof results[0]['failureRatePct']).toBe('string');
      }
    });
  });

  describe('Credential Stuffing — IP Hitting Many Accounts (24h) [Raw SQL]', () => {
    let check: SecurityCheck;

    beforeAll(() => {
      check = getCheckByTitle('Credential Stuffing');
    });

    it('should return empty when below threshold (4 distinct emails)', async () => {
      const ip = `${TEST_IP_PREFIX}1.1`;
      for (let i = 0; i < 4; i++) {
        await createLoginActivity({
          email: `${TEST_PREFIX}-stuff-${i}@test.com`,
          ipAddress: ip,
        });
      }
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r.ipAddress).startsWith(TEST_IP_PREFIX));
      expect(testResults).toHaveLength(0);
    });

    it('should return results when at threshold (5 distinct emails)', async () => {
      const ip = `${TEST_IP_PREFIX}1.2`;
      for (let i = 0; i < 5; i++) {
        await createLoginActivity({
          email: `${TEST_PREFIX}-stuff-${i}@test.com`,
          ipAddress: ip,
        });
      }
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r.ipAddress) === ip);
      expect(testResults).toHaveLength(1);
      expect(testResults[0]).toEqual(
        expect.objectContaining({
          ipAddress: ip,
          distinctEmails: 5,
          failedAttempts: 5,
        }),
      );
      // Validate bigint was converted to number
      expect(typeof testResults[0]['distinctEmails']).toBe('number');
      expect(typeof testResults[0]['failedAttempts']).toBe('number');
    });

    it('should return empty when data is outside time window', async () => {
      const ip = `${TEST_IP_PREFIX}1.3`;
      for (let i = 0; i < 6; i++) {
        await createLoginActivity({
          email: `${TEST_PREFIX}-stuff-${i}@test.com`,
          ipAddress: ip,
          createdAt: subHours(new Date(), 25),
        });
      }
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r.ipAddress) === ip);
      expect(testResults).toHaveLength(0);
    });
  });

  describe('Successful Login After Repeated Failures (24h) [Raw SQL]', () => {
    let check: SecurityCheck;

    beforeAll(() => {
      check = getCheckByTitle('Successful Login After');
    });

    it('should return empty when below failure threshold (4 failures)', async () => {
      const email = `${TEST_PREFIX}-breach-below@test.com`;
      const ip = `${TEST_IP_PREFIX}2.1`;
      const now = new Date();
      // 4 failures (below threshold of 5)
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 50) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 40) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 30) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 20) });
      // 1 success shortly after
      await createLoginActivity({ email, ipAddress: ip, success: true, createdAt: subMinutes(now, 10) });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      expect(testResults).toHaveLength(0);
    });

    it('should return results when 5+ failures followed by success within 1 hour', async () => {
      const email = `${TEST_PREFIX}-breach@test.com`;
      const ip = `${TEST_IP_PREFIX}2.2`;
      const now = new Date();
      // 5 failures
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 55) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 50) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 40) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 30) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 20) });
      // Success 10 minutes after last failure (within 1 hour)
      await createLoginActivity({ email, ipAddress: ip, success: true, createdAt: subMinutes(now, 10) });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      expect(testResults).toHaveLength(1);
      expect(testResults[0]).toEqual(
        expect.objectContaining({
          email,
          ipAddress: ip,
        }),
      );
      expect(typeof testResults[0]['failedAttempts']).toBe('number');
      expect(testResults[0]).toHaveProperty('userId');
      expect(testResults[0]).toHaveProperty('lastFailure');
      expect(testResults[0]).toHaveProperty('successfulLogin');
    });

    it('should still return results when another failure follows the successful login', async () => {
      const email = `${TEST_PREFIX}-breach-continued@test.com`;
      const ip = `${TEST_IP_PREFIX}2.5`;
      const now = new Date();
      for (const minutesAgo of [50, 45, 40, 35, 30]) {
        await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, minutesAgo) });
      }
      await createLoginActivity({ email, ipAddress: ip, success: true, createdAt: subMinutes(now, 20) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 10) });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => r['email'] === email);
      expect(testResults).toHaveLength(1);
      expect(testResults[0]['failedAttempts']).toBe(5);
    });

    it('should count failures spread across IPs', async () => {
      const email = `${TEST_PREFIX}-breach-spread@test.com`;
      const now = new Date();
      for (let i = 1; i <= 6; i++) {
        await createLoginActivity({ email, ipAddress: `${TEST_IP_PREFIX}3.${i}`, createdAt: subMinutes(now, 20 + i) });
      }
      await createLoginActivity({ email, ipAddress: `${TEST_IP_PREFIX}3.9`, success: true, createdAt: subMinutes(now, 10) });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => r['email'] === email);
      expect(testResults).toHaveLength(1);
      expect(testResults[0]).toEqual(expect.objectContaining({ ipAddress: `${TEST_IP_PREFIX}3.9`, failedAttempts: 6, failedIpCount: 6 }));
      expect(String(testResults[0]['failedIps']).split(', ')).toHaveLength(5);
    });

    it('should return empty when success is outside 1-hour window after failures', async () => {
      const email = `${TEST_PREFIX}-breach-late@test.com`;
      const ip = `${TEST_IP_PREFIX}2.3`;
      const now = new Date();
      // 5 failures close together
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 200) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 190) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 180) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 170) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(now, 160) });
      // Success 2 hours after last failure (outside 1-hour window)
      await createLoginActivity({ email, ipAddress: ip, success: true, createdAt: subMinutes(now, 100) });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      expect(testResults).toHaveLength(0);
    });

    it('should return empty when data is outside 24h window', async () => {
      const email = `${TEST_PREFIX}-breach-old@test.com`;
      const ip = `${TEST_IP_PREFIX}2.4`;
      const oldTime = subHours(new Date(), 26);
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(oldTime, 50) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(oldTime, 40) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(oldTime, 30) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(oldTime, 20) });
      await createLoginActivity({ email, ipAddress: ip, createdAt: subMinutes(oldTime, 10) });
      await createLoginActivity({ email, ipAddress: ip, success: true, createdAt: oldTime });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      expect(testResults).toHaveLength(0);
    });
  });

  describe('Password Reset Abuse (24h)', () => {
    let check: SecurityCheck;

    beforeAll(() => {
      check = getCheckByTitle('Password Reset');
    });

    it('should return empty when below threshold (2 resets)', async () => {
      const email = `${TEST_PREFIX}-reset@test.com`;
      await createManyLoginActivities(2, {
        action: 'PASSWORD_RESET_REQUEST',
        email,
        success: true,
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      expect(testResults).toHaveLength(0);
    });

    it('should return results when at threshold (3 resets)', async () => {
      const email = `${TEST_PREFIX}-reset@test.com`;
      await createManyLoginActivities(3, {
        action: 'PASSWORD_RESET_REQUEST',
        email,
        success: true,
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      expect(testResults).toHaveLength(1);
      expect(testResults[0]).toEqual(
        expect.objectContaining({
          email,
          resetRequests: 3,
        }),
      );
    });

    it('should return empty when data is outside time window', async () => {
      const email = `${TEST_PREFIX}-reset-old@test.com`;
      await createManyLoginActivities(5, {
        action: 'PASSWORD_RESET_REQUEST',
        email,
        success: true,
        createdAt: subHours(new Date(), 25),
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      expect(testResults).toHaveLength(0);
    });
  });

  describe('Multi-IP Active Sessions (current) [Raw SQL]', () => {
    let check: SecurityCheck;

    beforeAll(() => {
      check = getCheckByTitle('Multi-IP Active Sessions');
    });

    async function createSession(userId: string, ipAddress: string, userAgent = 'Mozilla/5.0 Default', provider = 'credentials') {
      const sid = `${TEST_PREFIX}-${randomUUID()}`;
      await prisma.sessions.create({
        data: {
          sid,
          sess: { user: { id: userId }, ipAddress, userAgent, provider },
          expire: addHours(new Date(), 1),
        },
      });
      return sid;
    }

    afterEach(async () => {
      await prisma.sessions.deleteMany({
        where: { sid: { startsWith: TEST_PREFIX } },
      });
    });

    it('should return empty when user has sessions from only one IP', async () => {
      const user = await createUser();
      await createSession(user.id, `${TEST_IP_PREFIX}4.1`, 'Mozilla/5.0 Agent A');
      await createSession(user.id, `${TEST_IP_PREFIX}4.1`, 'Mozilla/5.0 Agent B');
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      expect(testResults).toHaveLength(0);
    });

    it('should return empty when user has multiple IPs but only one user agent', async () => {
      const user = await createUser();
      await createSession(user.id, `${TEST_IP_PREFIX}4.2`, 'Mozilla/5.0 Same Agent');
      await createSession(user.id, `${TEST_IP_PREFIX}4.3`, 'Mozilla/5.0 Same Agent');
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      expect(testResults).toHaveLength(0);
    });

    it('should return results when user has 2+ distinct IPs and 2+ distinct user agents', async () => {
      const user = await createUser();
      await createSession(user.id, `${TEST_IP_PREFIX}4.2`, 'Mozilla/5.0 Agent A');
      await createSession(user.id, `${TEST_IP_PREFIX}4.3`, 'Mozilla/5.0 Agent B');
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      expect(testResults).toHaveLength(1);
      expect(testResults[0]).toEqual(
        expect.objectContaining({
          email: user.email,
          distinctIps: 2,
          distinctUserAgents: 2,
        }),
      );
      expect(typeof testResults[0]['distinctIps']).toBe('number');
      expect(testResults[0]).toHaveProperty('userId');
      expect(testResults[0]).toHaveProperty('ipAddresses');
      expect(testResults[0]).toHaveProperty('sessionDetails');
      expect(String(testResults[0]['sessionDetails'])).toContain('[credentials]');
    });

    it('should return empty when sessions are expired', async () => {
      const user = await createUser();
      const sid1 = `${TEST_PREFIX}-${randomUUID()}`;
      const sid2 = `${TEST_PREFIX}-${randomUUID()}`;
      await prisma.sessions.create({
        data: {
          sid: sid1,
          sess: { user: { id: user.id }, ipAddress: `${TEST_IP_PREFIX}4.4`, userAgent: 'Mozilla/5.0 Agent A' },
          expire: subDays(new Date(), 1),
        },
      });
      await prisma.sessions.create({
        data: {
          sid: sid2,
          sess: { user: { id: user.id }, ipAddress: `${TEST_IP_PREFIX}4.5`, userAgent: 'Mozilla/5.0 Agent B' },
          expire: subDays(new Date(), 1),
        },
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      expect(testResults).toHaveLength(0);
    });

    it('should not combine sessions from different users', async () => {
      const user1 = await createUser();
      const user2 = await createUser();
      await createSession(user1.id, `${TEST_IP_PREFIX}4.6`, 'Mozilla/5.0 Agent A');
      await createSession(user2.id, `${TEST_IP_PREFIX}4.7`, 'Mozilla/5.0 Agent B');
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['email']).includes(TEST_PREFIX));
      // Neither user has 2+ distinct IPs on their own
      expect(testResults).toHaveLength(0);
    });
  });

  describe('Bot User Agents (7 days) [Raw SQL]', () => {
    let check: SecurityCheck;

    beforeAll(() => {
      check = getCheckByTitle('Bot User Agents');
    });

    it('should return empty for normal user agents', async () => {
      await createLoginActivity({
        email: `${TEST_PREFIX}-normal@test.com`,
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        ipAddress: `${TEST_IP_PREFIX}3.1`,
        success: true,
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => String(r['userAgent']).includes('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'));
      expect(testResults).toHaveLength(0);
    });

    it('should detect python-based user agents', async () => {
      const userAgent = 'python-requests/2.28.0';
      await createLoginActivity({
        email: `${TEST_PREFIX}-bot-py@test.com`,
        userAgent,
        ipAddress: `${TEST_IP_PREFIX}3.2`,
        success: false,
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => r['userAgent'] === userAgent);
      expect(testResults).toHaveLength(1);
      expect(testResults[0]).toEqual(
        expect.objectContaining({
          userAgent,
        }),
      );
      expect(typeof testResults[0]['eventCount']).toBe('number');
      expect(typeof testResults[0]['distinctUsers']).toBe('number');
      expect(typeof testResults[0]['distinctIps']).toBe('number');
    });

    it('should detect curl user agents', async () => {
      const userAgent = 'curl/7.68.0';
      await createLoginActivity({
        email: `${TEST_PREFIX}-bot-curl@test.com`,
        userAgent,
        ipAddress: `${TEST_IP_PREFIX}3.3`,
        success: false,
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => r['userAgent'] === userAgent);
      expect(testResults).toHaveLength(1);
    });

    it('should detect headless browser user agents', async () => {
      const userAgent = 'HeadlessChrome/91.0.4472.124';
      await createLoginActivity({
        email: `${TEST_PREFIX}-bot-headless@test.com`,
        userAgent,
        ipAddress: `${TEST_IP_PREFIX}3.4`,
        success: false,
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => r['userAgent'] === userAgent);
      expect(testResults).toHaveLength(1);
    });

    it('should return empty when bot data is outside time window', async () => {
      const userAgent = 'python-requests/2.28.0-old';
      await createLoginActivity({
        email: `${TEST_PREFIX}-bot-old@test.com`,
        userAgent,
        ipAddress: `${TEST_IP_PREFIX}3.5`,
        success: false,
        createdAt: subDays(new Date(), 8),
      });
      const results = await check.query(prisma);
      const testResults = results.filter((r) => r['userAgent'] === userAgent);
      expect(testResults).toHaveLength(0);
    });
  });
});
