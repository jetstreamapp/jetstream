import { beforeEach, describe, expect, it, vi } from 'vitest';
import { linkTeamToStripe } from '../team-provisioning.service';

const mocks = vi.hoisted(() => ({
  updateCustomer: vi.fn(),
  updateSubscription: vi.fn(),
  withOwner: vi.fn((_customerId, _owner, operation) => operation()),
  listSubscriptions: vi.fn(async () => [{ id: 'sub_1' }]),
}));
const dbMock = await vi.hoisted(async () =>
  (await vi.importActual<typeof import('@jetstream/prisma/testing')>('@jetstream/prisma/testing')).createDbMock(),
);
vi.mock('@jetstream/api-config', () => ({
  prisma: dbMock,
  getLogger: () => ({ error: vi.fn() }),
  withStripeCustomerOwner: mocks.withOwner,
}));
vi.mock('@jetstream/audit-logs', () => ({
  createAuditLog: vi.fn(),
  AuditLogAction: { ADMIN_TEAM_STRIPE_LINKED: 'linked' },
  AuditLogResource: { TEAM: 'team' },
}));
vi.mock('../../stripe/stripe.client', () => ({
  getStripe: () => ({ customers: { update: mocks.updateCustomer }, subscriptions: { update: mocks.updateSubscription } }),
}));
vi.mock('../../stripe/stripe-customers.service', () => ({ listCurrentSubscriptions: mocks.listSubscriptions }));
vi.mock('../team-members.service', () => ({}));

describe('provisioned team Stripe link', () => {
  const link = () =>
    linkTeamToStripe('team-1', { email: 'admin@test.invalid', name: null, picture: null }, { ipAddress: undefined, userAgent: undefined });
  beforeEach(() => {
    vi.clearAllMocks();
    dbMock.orm.public.TeamBillingAccount.first.mockResolvedValue({ customerId: 'cus_1' });
  });

  it('leaves Stripe metadata untouched after an ownership conflict and permits a later retry', async () => {
    mocks.withOwner.mockRejectedValueOnce(new Error('ownership conflict'));
    await expect(link()).resolves.toEqual({ customerMetadataUpdated: false, subscriptionsNudged: [], error: 'ownership conflict' });
    expect(mocks.listSubscriptions).not.toHaveBeenCalled();
    expect(mocks.updateCustomer).not.toHaveBeenCalled();
    expect(mocks.updateSubscription).not.toHaveBeenCalled();
    await expect(link()).resolves.toEqual({ customerMetadataUpdated: true, subscriptionsNudged: ['sub_1'], error: null });
    expect(mocks.withOwner).toHaveBeenCalledWith('cus_1', { teamId: 'team-1' }, expect.any(Function));
    expect(mocks.updateCustomer).toHaveBeenCalledWith('cus_1', { metadata: { teamId: 'team-1', type: 'TEAM' } });
    expect(mocks.updateSubscription).toHaveBeenCalledWith('sub_1', { metadata: { teamId: 'team-1' } });
  });
});
