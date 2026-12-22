import { sendEmail } from '@jetstream/api-config';
import { beforeEach, describe, expect, it, vi, type MockedFunction } from 'vitest';
import { sendCloudflareSecurityAlertEmail, sendStatsSummaryEmail } from '../email';

vi.mock('@jetstream/api-config', () => ({
  ENV: { JETSTREAM_SERVER_URL: 'https://jetstream.example.com' },
  logger: { error: vi.fn() },
  sendEmail: vi.fn(),
}));

const mockSendEmail = sendEmail as MockedFunction<typeof sendEmail>;

const digestProps: Parameters<typeof sendCloudflareSecurityAlertEmail>[0] = {
  to: 'admin@example.com',
  mode: 'digest',
  generatedAt: 'today',
  windowDescription: 'Last 24 hours',
  zones: [{ zoneId: 'zone-ok', label: 'zone-ok' }],
  totals: { blocked: 0, challenged: 0, managed: 0, total: 0 },
  topRules: [],
  topIps: [],
  topCountries: [],
  topHosts: [],
  topPaths: [],
};

const statsProps: Parameters<typeof sendStatsSummaryEmail>[0] = {
  to: 'admin@example.com',
  generatedAt: 'today',
  stats: {
    activeSessions: 0,
    activeSessionUsers: 0,
    newUsersLast7d: 0,
    newUsersLast30d: 0,
    newUsersYtd: 0,
    activeUsersLast7d: 0,
    salesforceOrgsTotal: 0,
    salesforceOrgsNew7d: 0,
    salesforceOrgsNew30d: 0,
    payingIndividualUsers: 0,
    payingTeams: 0,
    passwordResetRequests7d: 0,
  },
  securityResults: [{ title: 'Brute Force', description: 'Failed logins', severity: 'high', rows: [] }],
};

describe('admin cron emails', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('surfaces delivery failures to the cron job', async () => {
    mockSendEmail.mockRejectedValue(new Error('mailgun is down'));

    await expect(sendCloudflareSecurityAlertEmail(digestProps)).rejects.toThrow('mailgun is down');
    await expect(sendStatsSummaryEmail(statsProps)).rejects.toThrow('mailgun is down');
  });

  it('shows a quiet day as all clear in the WAF digest', async () => {
    await sendCloudflareSecurityAlertEmail(digestProps);

    const { subject, html } = mockSendEmail.mock.calls[0][0];
    expect(subject).not.toContain('Incomplete Data');
    expect(html).toContain('No rule matches in this window');
    expect(html).not.toContain('Incomplete data');
  });

  it('warns instead of showing all clear when Cloudflare queries failed', async () => {
    await sendCloudflareSecurityAlertEmail({ ...digestProps, incompleteZones: [{ zoneId: 'zone-broken', label: 'zone-broken' }] });

    const { subject, html } = mockSendEmail.mock.calls[0][0];
    expect(subject).toContain('Incomplete Data');
    expect(html).toContain('Incomplete data');
    expect(html).toContain('zone-broken');
    expect(html).not.toContain('✓');
  });

  it('shows all clear in the stats summary only when every check ran', async () => {
    await sendStatsSummaryEmail(statsProps);
    const passing = mockSendEmail.mock.calls[0][0];
    expect(passing.subject).toBe('Jetstream Stats Summary — today');
    expect(passing.html).toContain('✓ All Clear');
    expect(passing.html).toContain('✓ No issues found');

    await sendStatsSummaryEmail({ ...statsProps, securityResults: [{ ...statsProps.securityResults[0], failed: true }] });
    const failing = mockSendEmail.mock.calls[1][0];
    expect(failing.subject).toContain('Security Checks Failed');
    expect(failing.html).toContain('This check failed to run');
    expect(failing.html).not.toContain('✓');
  });
});
