import { sendEmail } from '@jetstream/api-config';
import { PrismaClient } from '@jetstream/prisma';
import { addDays } from 'date-fns';
import Papa from 'papaparse';
import { vi } from 'vitest';
import { manageOrgExpiration } from '../utils/salesforce-org-expiration.utils';

vi.mock('@jetstream/email', () => ({ sendOrgExpirationWarningEmail: vi.fn() }));
vi.mock('@jetstream/api-config', () => ({ sendEmail: vi.fn() }));
vi.mock('@jetstream/audit-logs', () => ({ createAuditLog: vi.fn(), AuditLogAction: {}, AuditLogResource: {} }));
vi.mock('@jetstream/prisma', () => ({ PrismaClient: vi.fn() }));
vi.mock('../config/logger.config', () => ({ logger: { info: vi.fn(), error: vi.fn() } }));

/** Runs in test mode with stubbed query results and returns the parsed rows of each CSV attached to the summary email */
async function getSummaryRows({ username, email, orgName }: { username: string; email: string; orgName: string }) {
  const now = new Date();
  const org = { id: 1, uniqueId: 'org-1', username };
  const findMany = vi
    .fn()
    // Orgs to schedule
    .mockResolvedValueOnce([{ ...org, lastActivityAt: addDays(now, -25), updatedAt: now, expirationScheduledFor: null }])
    // Orgs with a notification due
    .mockResolvedValueOnce([{ ...org, jetstreamUser: { id: 'user-1', email, name: 'Test User', lastLoggedIn: now, preferences: null } }])
    // Orgs to expire
    .mockResolvedValueOnce([{ ...org, orgName, jetstreamUserId2: 'user-1' }]);

  await manageOrgExpiration({ salesforceOrg: { findMany } } as unknown as PrismaClient, now);

  expect(sendEmail).toHaveBeenCalledTimes(1);
  const attachments = vi.mocked(sendEmail).mock.calls[0][0].attachment as { filename: string; data: Buffer }[];
  return Object.fromEntries(
    attachments.map(({ filename, data }) => [filename, Papa.parse<Record<string, string>>(data.toString('utf-8'), { header: true }).data]),
  );
}

describe('Org expiration test mode summary CSV files', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('TEST_MODE', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should use the shared CSV escaping in every attachment', async () => {
    const rows = await getSummaryRows({ username: '+user@example.com', email: '-owner@example.com', orgName: '=Acme\nWest' });

    expect(rows).toEqual({
      'scheduled-orgs.csv': [expect.objectContaining({ username: "'+user@example.com" })],
      'notifications.csv': [expect.objectContaining({ orgUsername: "'+user@example.com", userEmail: "'-owner@example.com" })],
      'expired-orgs.csv': [expect.objectContaining({ username: "'+user@example.com", orgName: "'=Acme\nWest" })],
    });
  });

  it('should leave ordinary values unchanged', async () => {
    const rows = await getSummaryRows({ username: 'user@example.com', email: 'owner@example.com', orgName: 'Acme, Inc.' });

    expect(rows).toEqual({
      'scheduled-orgs.csv': [expect.objectContaining({ username: 'user@example.com' })],
      'notifications.csv': [expect.objectContaining({ orgUsername: 'user@example.com', userEmail: 'owner@example.com' })],
      'expired-orgs.csv': [expect.objectContaining({ username: 'user@example.com', orgName: 'Acme, Inc.' })],
    });
  });
});
