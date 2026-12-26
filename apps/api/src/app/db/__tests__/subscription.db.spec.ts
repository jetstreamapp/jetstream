import type { TransactionClient } from '@jetstream/prisma';
import { createDbMock, type DbMock } from '@jetstream/prisma/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SubscriptionDb from '../subscription.db';
import { getFilters } from './recorded-filters';

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));

const mocks = vi.hoisted(() => ({
  withTeamLock: vi.fn(),
  createTeamAuditLog: vi.fn(),
}));

vi.mock('@jetstream/api-config', async () => {
  const { createDbMock } = await import('./recorded-filters');
  const db = createDbMock();
  prismaMock.current = db;
  return {
    withLockedStripeCustomer: vi.fn(async (customerId: string, operation: (tx: unknown, owner: unknown) => unknown) =>
      operation(db, await db.orm.public.StripeCustomerOwner.where({ customerId }).first()),
    ),
    StripeCustomerOwnershipError: class extends Error {},
    withStripeCustomerOwnerTransaction: vi.fn((_customerId, _owner, operation) => operation(db)),
    ENV: {},
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    prisma: db,
  };
});
vi.mock('@prisma/orm-postgres/orm-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@prisma/orm-postgres/orm-client')>()),
  and: (...filters: unknown[]) => ({ and: filters }),
  or: (...filters: unknown[]) => ({ or: filters }),
  not: (filter: unknown) => ({ not: filter }),
}));
vi.mock('@jetstream/team-seats', () => ({
  withTeamLock: mocks.withTeamLock,
}));
vi.mock('@jetstream/audit-logs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jetstream/audit-logs')>();
  return { ...actual, createTeamAuditLog: mocks.createTeamAuditLog };
});

type SeatState = SubscriptionDb.TeamSeatState;
type BillingAccount = SubscriptionDb.TeamSeatBillingAccount;
type StripeSubscription = Parameters<typeof SubscriptionDb.updateTeamSubscriptionStateForCustomer>[0]['subscriptions'][number];

const PERIOD_END = new Date('2026-10-01T00:00:00.000Z');

function seatState(overrides: Partial<SeatState> = {}): SeatState {
  return {
    subscriptionItemId: 'si_1',
    quantity: 4,
    includedSeats: 0,
    periodEnd: PERIOD_END,
    pending: null,
    foreignScheduleId: null,
    ...overrides,
  };
}

function billingAccount(overrides: Partial<BillingAccount> = {}): BillingAccount {
  return {
    customerId: 'cus_1',
    manualBilling: false,
    licenseCountLimit: 4,
    seatQuantity: 4,
    includedSeats: 0,
    seatSubscriptionItemId: 'si_1',
    seatPeriodEnd: new Date(PERIOD_END),
    pendingSeatQuantity: null,
    pendingSeatEffectiveAt: null,
    seatScheduleId: null,
    ...overrides,
  };
}

function stripeSubscription(status = 'active'): StripeSubscription {
  return { id: 'sub_1', status, items: { data: [{ price: { id: 'price_TEAM_MONTHLY' } }] } } as unknown as StripeSubscription;
}

let subscriptionDb: typeof SubscriptionDb;
let db: DbMock;

const model = (name: string) => db.orm.public[name];

beforeEach(async () => {
  // Resetting modules re-runs the api-config mock factory, which hands the module under test a fresh client
  vi.resetModules();
  vi.clearAllMocks();
  subscriptionDb = await import('../subscription.db');
  db = prismaMock.current as DbMock;
  mocks.withTeamLock.mockImplementation(async (_teamId: string, fn: (tx: unknown) => Promise<unknown>) => fn(db));
  model('StripeCustomerOwner').first.mockResolvedValue({ userId: null, teamId: 'team_1' });
  model('Team').firstOrThrow.mockResolvedValue({
    id: 'team_1',
    billingAccount: { customerId: 'cus_1', manualBilling: false, licenseCountLimit: 4, seatScheduleId: null },
  });
  model('Team').updateFirst.mockResolvedValue({ id: 'team_1' });
  model('TeamBillingAccount').updateAll.mockResolvedValue([{ teamId: 'team_1' }]);
  model('Subscription').createAll.mockResolvedValue([{ id: 'row_1' }]);
  model('TeamSubscription').createAll.mockResolvedValue([{ id: 'row_1' }]);
});

describe('updateTeamSubscriptionStateForCustomer', () => {
  const run = (seat: SeatState | null, subscriptions = [stripeSubscription()]) =>
    subscriptionDb.updateTeamSubscriptionStateForCustomer({ teamId: 'team_1', customerId: 'cus_1', subscriptions, seatState: seat });

  it('runs under the team seat lock and upserts the subscription rows inside it', async () => {
    await run(seatState());

    expect(mocks.withTeamLock).toHaveBeenCalledWith('team_1', expect.any(Function));
    expect(model('TeamSubscription').deleteAndCount).toHaveBeenCalledTimes(1);
    expect(getFilters(model('TeamSubscription'))).toEqual([
      { teamId: 'team_1', customerId: 'cus_1' },
      { and: [{ not: { and: [{ subscriptionId: { eq: 'sub_1' } }, { priceId: { eq: 'price_TEAM_MONTHLY' } }] } }] },
    ]);
    expect(model('TeamSubscription').createAll).toHaveBeenCalledWith(
      [{ teamId: 'team_1', subscriptionId: 'sub_1', status: 'ACTIVE', customerId: 'cus_1', priceId: 'price_TEAM_MONTHLY' }],
      { onConflict: 'skip', conflictOn: ['teamId', 'subscriptionId', 'priceId'] },
    );
    expect(model('Team').updateFirst).toHaveBeenCalledWith({ billingStatus: 'ACTIVE' });
    expect(getFilters(model('Team'))).toContainEqual({ id: 'team_1' });
  });

  it('writes the seat mirror and the cap as max(quantity, includedSeats) for self-serve teams', async () => {
    await run(seatState({ quantity: 6 }));

    expect(getFilters(model('TeamBillingAccount'))).toEqual([{ teamId: 'team_1' }]);
    expect(model('TeamBillingAccount').updateAll).toHaveBeenCalledWith({
      seatQuantity: 6,
      includedSeats: 0,
      seatSubscriptionItemId: 'si_1',
      seatPeriodEnd: PERIOD_END,
      pendingSeatQuantity: null,
      pendingSeatEffectiveAt: null,
      seatScheduleId: null,
      licenseCountLimit: 6,
    });
  });

  it('lets a legacy plan with included seats keep those seats when the quantity is lower', async () => {
    await run(seatState({ quantity: 1, includedSeats: 5 }));

    expect(model('TeamBillingAccount').updateAll).toHaveBeenCalledWith(
      expect.objectContaining({ seatQuantity: 1, includedSeats: 5, licenseCountLimit: 5 }),
    );
  });

  it('writes the pending decrease fields', async () => {
    const effectiveAt = new Date('2026-10-01T00:00:00.000Z');
    await run(seatState({ pending: { quantity: 2, effectiveAt, scheduleId: 'sub_sched_1' } }));

    expect(model('TeamBillingAccount').updateAll).toHaveBeenCalledWith(
      expect.objectContaining({
        pendingSeatQuantity: 2,
        pendingSeatEffectiveAt: effectiveAt,
        seatScheduleId: 'sub_sched_1',
        licenseCountLimit: 4,
      }),
    );
  });

  it('nulls the mirrors but keeps the cap when there is no active team item', async () => {
    await run(null, []);

    const [data] = model('TeamBillingAccount').updateAll.mock.calls[0];
    expect(data).toEqual({
      seatQuantity: null,
      includedSeats: 0,
      seatSubscriptionItemId: null,
      seatPeriodEnd: null,
      pendingSeatQuantity: null,
      pendingSeatEffectiveAt: null,
      seatScheduleId: null,
    });
    expect(data).not.toHaveProperty('licenseCountLimit');
    expect(model('Team').updateFirst).toHaveBeenCalledWith({ billingStatus: 'PAST_DUE' });
  });

  it('never writes seat fields for manual-billing teams and marks them MANUAL', async () => {
    model('Team').firstOrThrow.mockResolvedValue({
      id: 'team_1',
      billingAccount: { customerId: 'cus_1', manualBilling: true, licenseCountLimit: 50, seatScheduleId: null },
    });

    await run(seatState({ quantity: 6 }));

    expect(model('TeamBillingAccount').updateAll).not.toHaveBeenCalled();
    expect(model('Team').updateFirst).toHaveBeenCalledWith({ billingStatus: 'MANUAL' });
    expect(mocks.createTeamAuditLog).not.toHaveBeenCalled();
  });

  it('skips seat writes when the team has no billing account', async () => {
    model('Team').firstOrThrow.mockResolvedValue({ id: 'team_1', billingAccount: null });

    await run(seatState());

    expect(model('TeamBillingAccount').updateAll).not.toHaveBeenCalled();
  });

  it('skips a customer that stopped being the team billing customer before the lock was taken', async () => {
    // e.g. a checkout for this team bound a replacement customer while an old customer's event was in flight
    await subscriptionDb.updateTeamSubscriptionStateForCustomer({
      teamId: 'team_1',
      customerId: 'cus_old',
      subscriptions: [stripeSubscription()],
      seatState: seatState({ quantity: 1 }),
    });

    expect(model('Team').updateFirst).not.toHaveBeenCalled();
    expect(model('TeamSubscription').createAll).not.toHaveBeenCalled();
    expect(model('TeamBillingAccount').updateAll).not.toHaveBeenCalled();
  });

  it('marks the team PAST_DUE when any subscription is past due', async () => {
    await run(seatState(), [stripeSubscription('past_due')]);

    expect(model('Team').updateFirst).toHaveBeenCalledWith({ billingStatus: 'PAST_DUE' });
  });

  it('records a system audit entry when a scheduled decrease lands and lowers the cap', async () => {
    model('Team').firstOrThrow.mockResolvedValue({
      id: 'team_1',
      billingAccount: { customerId: 'cus_1', manualBilling: false, licenseCountLimit: 5, seatScheduleId: 'sub_sched_1' },
    });

    await run(seatState({ quantity: 3 }));

    expect(mocks.createTeamAuditLog).toHaveBeenCalledWith({
      teamId: 'team_1',
      action: 'TEAM_SEATS_DECREASE_APPLIED',
      resource: 'team_seats',
      resourceId: 'team_1',
      metadata: { previousSeats: 5, newSeats: 3, scheduleId: 'sub_sched_1' },
    });
    expect(mocks.createTeamAuditLog.mock.calls[0][0]).not.toHaveProperty('userId');
  });

  it('does not record an applied decrease for increases, unchanged caps, or teams without a prior cap', async () => {
    await run(seatState({ quantity: 9 }));
    await run(seatState({ quantity: 4 }));
    model('Team').firstOrThrow.mockResolvedValue({
      id: 'team_1',
      billingAccount: { customerId: 'cus_1', manualBilling: false, licenseCountLimit: null, seatScheduleId: null },
    });
    await run(seatState({ quantity: 1 }));
    await run(null, []);

    expect(mocks.createTeamAuditLog).not.toHaveBeenCalled();
  });
});

describe('isTeamSeatStateInSync', () => {
  it('is always in sync for manual-billing teams and teams without a billing account', () => {
    expect(subscriptionDb.isTeamSeatStateInSync(billingAccount({ manualBilling: true, seatQuantity: 99 }), seatState())).toBe(true);
    expect(subscriptionDb.isTeamSeatStateInSync(null, seatState())).toBe(true);
  });

  it('is in sync when every mirrored column and the cap match Stripe', () => {
    expect(subscriptionDb.isTeamSeatStateInSync(billingAccount(), seatState())).toBe(true);
    expect(
      subscriptionDb.isTeamSeatStateInSync(
        billingAccount({ pendingSeatQuantity: 2, pendingSeatEffectiveAt: new Date(PERIOD_END), seatScheduleId: 'sub_sched_1' }),
        seatState({ pending: { quantity: 2, effectiveAt: PERIOD_END, scheduleId: 'sub_sched_1' } }),
      ),
    ).toBe(true);
  });

  it.each([
    ['quantity', billingAccount({ seatQuantity: 3 }), seatState()],
    ['item id', billingAccount({ seatSubscriptionItemId: 'si_old' }), seatState()],
    ['period end', billingAccount({ seatPeriodEnd: new Date('2026-11-01T00:00:00.000Z') }), seatState()],
    ['included seats', billingAccount({ includedSeats: 5 }), seatState()],
    ['pending quantity', billingAccount(), seatState({ pending: { quantity: 2, effectiveAt: PERIOD_END, scheduleId: 'sub_sched_1' } })],
    [
      'schedule id',
      billingAccount({ pendingSeatQuantity: 2, pendingSeatEffectiveAt: new Date(PERIOD_END), seatScheduleId: 'sub_sched_old' }),
      seatState({ pending: { quantity: 2, effectiveAt: PERIOD_END, scheduleId: 'sub_sched_1' } }),
    ],
    ['cap', billingAccount({ licenseCountLimit: 3 }), seatState()],
    [
      'cap for a legacy plan',
      billingAccount({ seatQuantity: 1, includedSeats: 5, licenseCountLimit: 1 }),
      seatState({ quantity: 1, includedSeats: 5 }),
    ],
  ])('drifts when the %s differs', (_label, account, state) => {
    expect(subscriptionDb.isTeamSeatStateInSync(account, state)).toBe(false);
  });

  it('expects empty mirrors and any cap when Stripe has no team item', () => {
    const emptyMirrors = billingAccount({ seatQuantity: null, seatSubscriptionItemId: null, seatPeriodEnd: null, licenseCountLimit: 7 });
    expect(subscriptionDb.isTeamSeatStateInSync(emptyMirrors, null)).toBe(true);
    expect(subscriptionDb.isTeamSeatStateInSync(billingAccount(), null)).toBe(false);
  });
});

describe('pending decrease writers', () => {
  it('sets the pending decrease fields', async () => {
    await subscriptionDb.setPendingSeatDecrease(db as unknown as TransactionClient, {
      teamId: 'team_1',
      quantity: 2,
      effectiveAt: PERIOD_END,
      scheduleId: 'sub_sched_1',
    });

    expect(getFilters(model('TeamBillingAccount'))).toEqual([{ teamId: 'team_1' }]);
    expect(model('TeamBillingAccount').updateAll).toHaveBeenCalledWith({
      pendingSeatQuantity: 2,
      pendingSeatEffectiveAt: PERIOD_END,
      seatScheduleId: 'sub_sched_1',
    });
  });

  it('clears the pending decrease fields', async () => {
    await subscriptionDb.clearPendingSeatDecrease({ teamId: 'team_1' });

    expect(getFilters(model('TeamBillingAccount'))).toEqual([{ teamId: 'team_1' }]);
    expect(model('TeamBillingAccount').updateAll).toHaveBeenCalledWith({
      pendingSeatQuantity: null,
      pendingSeatEffectiveAt: null,
      seatScheduleId: null,
    });
  });
});

describe('updateSubscriptionStateForCustomer', () => {
  const subscriptionWithPrices = (id: string, ...priceIds: string[]) =>
    ({ id, status: 'active', items: { data: priceIds.map((priceId) => ({ price: { id: priceId } })) } }) as unknown as StripeSubscription;

  const run = (subscriptions: StripeSubscription[]) =>
    subscriptionDb.updateSubscriptionStateForCustomer({ userId: 'user_1', customerId: 'cus_1', subscriptions });

  // A row cascaded from the customer that held the account before keeps its own subscription id, so on the same
  // price only the pair tells it apart from the current one
  it('deletes every row whose (subscription, price) pair Stripe no longer reports', async () => {
    await run([subscriptionWithPrices('sub_1', 'price_PRO_MONTHLY', 'price_ADDON')]);

    expect(model('Subscription').deleteAndCount).toHaveBeenCalledTimes(1);
    expect(getFilters(model('Subscription')).slice(0, 2)).toEqual([
      { userId: 'user_1', customerId: 'cus_1' },
      {
        and: [
          { not: { and: [{ subscriptionId: { eq: 'sub_1' } }, { priceId: { eq: 'price_PRO_MONTHLY' } }] } },
          { not: { and: [{ subscriptionId: { eq: 'sub_1' } }, { priceId: { eq: 'price_ADDON' } }] } },
        ],
      },
    ]);
    expect(model('Subscription').createAll).toHaveBeenCalledTimes(2);
    expect(model('Subscription').createAll).toHaveBeenCalledWith(
      [{ userId: 'user_1', subscriptionId: 'sub_1', priceId: 'price_PRO_MONTHLY', status: 'ACTIVE', customerId: 'cus_1' }],
      { onConflict: 'skip', conflictOn: ['userId', 'subscriptionId', 'priceId'] },
    );
  });

  it('clears every row for the customer when Stripe reports nothing current', async () => {
    await run([]);

    expect(model('Subscription').deleteAndCount).toHaveBeenCalledTimes(1);
    // An empty `and()` matches everything, leaving the customer filter as the only restriction
    expect(getFilters(model('Subscription'))).toEqual([{ userId: 'user_1', customerId: 'cus_1' }, { and: [] }]);
    expect(model('Subscription').createAll).not.toHaveBeenCalled();
  });
});

describe('cancelAllSubscriptionsForUser', () => {
  it('does not cancel either account for a disputed customer', async () => {
    model('StripeCustomerOwner').first.mockResolvedValueOnce({ userId: 'user_1', teamId: 'team_1' });
    await expect(subscriptionDb.cancelAllSubscriptionsForUser({ customerId: 'cus_1' })).rejects.toThrow();
    expect(model('Subscription').updateAndCount).not.toHaveBeenCalled();
    expect(model('TeamSubscription').updateAndCount).not.toHaveBeenCalled();
    expect(model('TeamBillingAccount').updateAndCount).not.toHaveBeenCalled();
    expect(model('Team').updateAndCount).not.toHaveBeenCalled();
  });

  it('cancels subscription rows and clears any pending seat decrease for the customer', async () => {
    await subscriptionDb.cancelAllSubscriptionsForUser({ customerId: 'cus_1' });

    expect(getFilters(model('Subscription'))).toEqual([{ customerId: 'cus_1' }]);
    expect(model('Subscription').updateAndCount).toHaveBeenCalledWith({ status: 'CANCELED' });
    expect(getFilters(model('TeamSubscription'))).toEqual([{ customerId: 'cus_1' }]);
    expect(model('TeamSubscription').updateAndCount).toHaveBeenCalledWith({ status: 'CANCELED' });
    expect(getFilters(model('TeamBillingAccount'))).toEqual([{ customerId: 'cus_1' }]);
    expect(model('TeamBillingAccount').updateAndCount).toHaveBeenCalledWith({
      pendingSeatQuantity: null,
      pendingSeatEffectiveAt: null,
      seatScheduleId: null,
    });
  });

  it('marks a self-serve team past due so its seat cap stops granting seats', async () => {
    await subscriptionDb.cancelAllSubscriptionsForUser({ customerId: 'cus_1' });

    expect(getFilters(model('Team'))).toEqual([{ billingAccount: { some: { customerId: 'cus_1', manualBilling: false } } }]);
    expect(model('Team').updateAndCount).toHaveBeenCalledWith({ billingStatus: 'PAST_DUE' });
  });
});

describe('seat lookups', () => {
  it('selects billing status and every seat column for the seat service', async () => {
    model('Team').firstOrThrow.mockResolvedValue({ id: 'team_1', billingStatus: 'ACTIVE', billingAccount: billingAccount() });

    const team = await subscriptionDb.getTeamBillingAccountForSeats({ teamId: 'team_1' });

    expect(getFilters(model('Team'))).toEqual([{ id: 'team_1' }]);
    expect(model('Team').select).toHaveBeenCalledWith('id', 'billingStatus');
    const [relation, refineBillingAccount] = model('Team').include.mock.calls[0];
    expect(relation).toBe('billingAccount');
    const billingAccountQuery = createDbMock().orm.public.TeamBillingAccount;
    refineBillingAccount(billingAccountQuery);
    expect(billingAccountQuery.select).toHaveBeenCalledWith(
      'customerId',
      'manualBilling',
      'licenseCountLimit',
      'seatQuantity',
      'includedSeats',
      'seatSubscriptionItemId',
      'seatPeriodEnd',
      'pendingSeatQuantity',
      'pendingSeatEffectiveAt',
      'seatScheduleId',
    );
    expect(team.billingAccount?.customerId).toBe('cus_1');
  });
});
