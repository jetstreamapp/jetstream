import { sendStatsSummaryEmail } from '@jetstream/email';
import type { DbClient } from '@jetstream/prisma';
import { createDbMock } from '@jetstream/prisma/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SECURITY_CHECKS } from '../utils/security-anomaly.utils';
import { gatherAndSendStatsSummary } from '../utils/stats-summary.utils';

vi.mock('../config/env-config', () => ({ ENV: { ADMIN_NOTIFICATION_EMAIL: 'admin@example.com' } }));

vi.mock('@jetstream/email', () => ({ sendStatsSummaryEmail: vi.fn() }));

vi.mock('../utils/security-anomaly.utils', () => ({
  SECURITY_CHECKS: [
    { title: 'Healthy check', description: '', severity: 'high', query: vi.fn() },
    { title: 'Broken check', description: '', severity: 'high', query: vi.fn() },
  ],
}));

const dbMock = createDbMock();
const COUNTED_MODELS = ['sessions', 'User', 'SalesforceOrg', 'BillingAccount', 'TeamBillingAccount', 'LoginActivity'];
COUNTED_MODELS.forEach((model) => dbMock.orm.public[model].aggregate.mockResolvedValue({ total: 0 }));
// Grouped queries answer with one row per group rather than a single total
dbMock.orm.public.LoginActivity.groupBy.mockReturnValue({ aggregate: vi.fn().mockResolvedValue([]) });
dbMock.query.mockResolvedValue([{ count: 0 }]);
const prisma = dbMock as unknown as DbClient;

const [healthyCheck, brokenCheck] = SECURITY_CHECKS;

describe('gatherAndSendStatsSummary', () => {
  beforeEach(() => {
    vi.mocked(sendStatsSummaryEmail).mockReset();
    vi.mocked(healthyCheck.query).mockResolvedValue([]);
    vi.mocked(brokenCheck.query).mockResolvedValue([]);
  });

  it('succeeds when every check ran', async () => {
    await expect(gatherAndSendStatsSummary(prisma)).resolves.toBeUndefined();
    expect(sendStatsSummaryEmail).toHaveBeenCalledTimes(1);
  });

  it('reports a check that threw as failed, then fails the run', async () => {
    vi.mocked(brokenCheck.query).mockRejectedValue(new Error('query timeout'));

    await expect(gatherAndSendStatsSummary(prisma)).rejects.toThrow('1 security check(s) failed to run: Broken check');

    const { securityResults } = vi.mocked(sendStatsSummaryEmail).mock.calls[0][0];
    expect(securityResults.map(({ title, failed }) => ({ title, failed }))).toEqual([
      { title: 'Healthy check', failed: false },
      { title: 'Broken check', failed: true },
    ]);
  });
});
