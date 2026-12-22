import { assertStripeCustomerOwner, logger, StripeCustomerOwnershipError } from '@jetstream/api-config';
import { STRIPE_PRICE_KEYS } from '@jetstream/types';
import { fromUnixTime } from 'date-fns';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as StripeSeatsService from '../stripe-seats.service';
import type * as StripeService from '../stripe.service';

// `stripe` v22 ships its types inline per module format, so `import type Stripe from 'stripe'` here
// resolves to the ESM declarations while the service resolves to the CJS ones - structurally identical
// but nominally distinct. Derive the fixture types from the service itself to stay on one identity.
type StripeCustomer = Parameters<typeof StripeService.saveOrUpdateSubscription>[0]['customer'];
type StripeSubscription = Parameters<typeof StripeSeatsService.resolveTeamSeatState>[0][number];
type LiveStripeCustomer = Parameters<typeof StripeService.hasCurrentTeamPlanSubscription>[0];

const mocks = vi.hoisted(() => ({
  transaction: {},
  customersRetrieve: vi.fn(),
  customersUpdate: vi.fn(async () => ({ id: 'cus_1' })),
  pricesRetrieve: vi.fn(),
  pricesList: vi.fn(),
  checkoutSessionsCreate: vi.fn(async () => ({ id: 'cs_1', url: 'https://checkout.stripe.com/cs_1' })),
  subscriptionItemsUpdate: vi.fn(async () => ({ id: 'si_1' })),
  schedulesCreate: vi.fn(),
  schedulesUpdate: vi.fn(),
  schedulesRelease: vi.fn(async () => ({})),
  schedulesRetrieve: vi.fn(),
  schedulesCancel: vi.fn(),
  invoicesCreatePreview: vi.fn(),
  invoicesList: vi.fn(),
  webhooksConstructEvent: vi.fn(),
  parseEventNotification: vi.fn(),
  // Reports the customer the team ends up billed on; by default the one it was given
  upsertTeamWithBillingAccount: vi.fn(async ({ billingAccountCustomerId }: { billingAccountCustomerId: string }) => ({
    id: 'team_new',
    customerId: billingAccountCustomerId,
  })),
  upsertBillingAccount: vi.fn(async ({ customerId }: { userId: string; customerId: string; canRepoint: boolean }) => ({ customerId })),
  checkoutSessionsRetrieve: vi.fn(),
  // An existing billing account keeps its customer, which is what the team sync compares against
  createBillingAccountIfNotExists: vi.fn(async ({ customerId }: { teamId: string; customerId: string }) => ({ customerId })),
  updateSubscriptionStateForCustomer: vi.fn(async () => ({})),
  updateTeamSubscriptionStateForCustomer: vi.fn(async () => ({})),
  getTeamBillingAccountForSeats: vi.fn(),
  isTeamSeatStateInSync: vi.fn(() => true),
  findTeamSubscriptions: vi.fn(async (): Promise<{ status: string }[]> => []),
  findTeamEntitlements: vi.fn(async () => ({})),
  findUserById: vi.fn(),
  findBillingAccountByCustomerId: vi.fn(),
  activeEntitlementsList: vi.fn(async () => ({ data: [] as { lookup_key: string }[] })),
  updateTeamEntitlements: vi.fn(async () => ({})),
}));

vi.mock('stripe', () => ({
  default: class {
    customers = {
      retrieve: mocks.customersRetrieve,
      update: mocks.customersUpdate,
      createFundingInstructions: vi.fn(async () => ({})),
      search: vi.fn(),
      create: vi.fn(),
    };
    entitlements = { activeEntitlements: { list: mocks.activeEntitlementsList } };
    webhooks = { constructEvent: mocks.webhooksConstructEvent };
    parseEventNotification = mocks.parseEventNotification;
    prices = { list: mocks.pricesList, retrieve: mocks.pricesRetrieve };
    checkout = {
      sessions: {
        create: mocks.checkoutSessionsCreate,
        retrieve: mocks.checkoutSessionsRetrieve,
        list: vi.fn(async () => ({ data: [] })),
        expire: vi.fn(),
      },
    };
    subscriptionItems = { update: mocks.subscriptionItemsUpdate };
    subscriptionSchedules = {
      create: mocks.schedulesCreate,
      update: mocks.schedulesUpdate,
      release: mocks.schedulesRelease,
      retrieve: mocks.schedulesRetrieve,
      // Present only so the tests can prove it is never called: cancelling a schedule cancels the subscription
      cancel: mocks.schedulesCancel,
    };
    invoices = { createPreview: mocks.invoicesCreatePreview, list: mocks.invoicesList };
  },
}));

vi.mock('@jetstream/api-config', () => ({
  assertStripeCustomerOwner: vi.fn(),
  withStripeCustomerOwner: vi.fn((_id, _owner, operation) => operation()),
  withStripeCustomerOwnerTransaction: vi.fn((_id, _owner, operation) => operation(mocks.transaction)),
  withLockedStripeCustomer: vi.fn((_id, operation) => operation(mocks.transaction, { userId: null, teamId: 'team_1' })),
  StripeCustomerOwnershipError: class extends Error {},
  ENV: {
    STRIPE_API_KEY: 'sk_test_x',
    STRIPE_WEBHOOK_SECRET: 'whsec_x',
    STRIPE_THIN_WEBHOOK_SECRET: 'whsec_thin',
    JETSTREAM_SERVER_URL: 'http://localhost:3333',
  },
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  prisma: { stripeCustomerOwner: { findUnique: vi.fn(async () => ({ userId: null, teamId: 'team_1' })) } },
}));
vi.mock('@jetstream/email', () => ({ sendWelcomeToProEmail: vi.fn(async () => undefined) }));

vi.mock('../../db/subscription.db', () => ({
  updateSubscriptionStateForCustomer: mocks.updateSubscriptionStateForCustomer,
  updateTeamSubscriptionStateForCustomer: mocks.updateTeamSubscriptionStateForCustomer,
  updateUserEntitlements: vi.fn(async () => ({})),
  updateTeamEntitlements: mocks.updateTeamEntitlements,
  getTeamBillingAccountForSeats: mocks.getTeamBillingAccountForSeats,
  isTeamSeatStateInSync: mocks.isTeamSeatStateInSync,
}));
vi.mock('../../db/team.db', () => ({
  upsertTeamWithBillingAccount: mocks.upsertTeamWithBillingAccount,
  createBillingAccountIfNotExists: mocks.createBillingAccountIfNotExists,
  findEntitlements: mocks.findTeamEntitlements,
  findSubscriptions: mocks.findTeamSubscriptions,
}));
vi.mock('../../db/user.db', () => ({
  findById: mocks.findUserById,
  upsertBillingAccount: mocks.upsertBillingAccount,
  findBillingAccountByCustomerId: mocks.findBillingAccountByCustomerId,
}));

const PERIOD_START = 1_760_000_000;
const PERIOD_END = 1_762_592_000;

const subscriptionWithPrice = (
  lookupKey: string,
  {
    quantity = 1,
    billingScheme = 'per_unit',
    schedule = null as string | null,
    itemId = 'si_1',
    metadata = {} as Record<string, string>,
  } = {},
) => ({
  id: 'sub_1',
  status: 'active',
  cancel_at: null,
  cancel_at_period_end: false,
  discounts: [],
  metadata,
  schedule,
  items: {
    object: 'list',
    data: [
      {
        id: itemId,
        quantity,
        current_period_start: PERIOD_START,
        current_period_end: PERIOD_END,
        price: {
          id: `price_${lookupKey}`,
          lookup_key: lookupKey,
          billing_scheme: billingScheme,
          recurring: { interval: 'month', interval_count: 1 },
        },
      },
    ],
  },
});

const customerWithPlan = (
  lookupKey: string,
  subscriptionOptions?: Parameters<typeof subscriptionWithPrice>[1],
  customerMetadata: Record<string, string> = { userId: 'user_1', type: 'USER' },
) =>
  ({
    id: 'cus_1',
    deleted: undefined,
    discount: null,
    metadata: customerMetadata,
    subscriptions: { object: 'list', data: [subscriptionWithPrice(lookupKey, subscriptionOptions)] },
  }) as unknown as StripeCustomer;

const asSubscriptions = (...subscriptions: ReturnType<typeof subscriptionWithPrice>[]) => subscriptions as unknown as StripeSubscription[];

const VOLUME_TIERS = [
  { up_to: 10, unit_amount: 2500, flat_amount: null },
  { up_to: null, unit_amount: 2000, flat_amount: null },
];
const LEGACY_GRADUATED_TIERS = [
  { up_to: 5, flat_amount: 110000, unit_amount: null },
  { up_to: null, flat_amount: null, unit_amount: 22000 },
];

// A far-future second phase: the decrease is still pending
const NOW_SECONDS = Math.floor(Date.now() / 1000);
const seatDecreaseSchedule = ({
  phaseTwoStart = NOW_SECONDS + 30 * 24 * 3600,
  metadata = { type: 'SEAT_DECREASE', teamId: 'team_1', seats: '3' } as Record<string, string>,
  status = 'active',
  // Defaults to the phase the wall clock is in; Stripe can lag behind it at a phase boundary
  currentPhaseStart = phaseTwoStart <= NOW_SECONDS ? phaseTwoStart : phaseTwoStart - 30 * 24 * 3600,
} = {}) => ({
  id: 'sub_sched_1',
  status,
  metadata,
  current_phase: { start_date: currentPhaseStart, end_date: currentPhaseStart + 30 * 24 * 3600 },
  phases: [
    {
      start_date: phaseTwoStart - 30 * 24 * 3600,
      end_date: phaseTwoStart,
      items: [{ price: 'price_TEAM_MONTHLY', quantity: 5 }],
      discounts: [],
    },
    {
      start_date: phaseTwoStart,
      end_date: phaseTwoStart + 30 * 24 * 3600,
      items: [{ price: 'price_TEAM_MONTHLY', quantity: 3 }],
      discounts: [],
    },
  ],
});

let stripeService: typeof StripeService;
let stripeSeatsService: typeof StripeSeatsService;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.isTeamSeatStateInSync.mockReturnValue(true);
  mocks.customersRetrieve.mockResolvedValue(customerWithPlan('TEAM_MONTHLY'));
  mocks.getTeamBillingAccountForSeats.mockResolvedValue({
    id: 'team_new',
    billingStatus: 'ACTIVE',
    billingAccount: { customerId: 'cus_1', manualBilling: false, licenseCountLimit: 1 },
  });
  // Jetstream still records the user as a personal subscriber whose entitlements already look
  // correct - the state that made the sync path report "nothing to do" and never create a team.
  mocks.findUserById.mockResolvedValue({
    id: 'user_1',
    billingAccount: { customerId: 'cus_1' },
    subscriptions: [{ id: 'sub_row_1' }],
    entitlements: { chromeExtension: true, googleDrive: true, desktop: true, recordSync: true },
  });
  stripeService = await import('../stripe.service');
  stripeSeatsService = await import('../stripe-seats.service');
});

describe('personal -> team plan upgrade', () => {
  it('creates the team from the subscription webhook', async () => {
    await stripeService.saveOrUpdateSubscription({ customer: customerWithPlan('TEAM_MONTHLY'), sendWelcomeEmail: false });

    expect(mocks.upsertTeamWithBillingAccount).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user_1', billingAccountCustomerId: 'cus_1' }),
    );
    expect(mocks.updateTeamSubscriptionStateForCustomer).toHaveBeenCalled();
  });

  it('names the team from the subscription when the subscription webhook is processed before checkout completes', async () => {
    // A brand-new TEAM customer: Stripe drops the null teamId it was created with, and
    // checkout.session.completed has not run yet to attach the team
    const customer = customerWithPlan('TEAM_MONTHLY', { metadata: { teamName: 'Acme Corp' } }, { userId: 'user_1', type: 'TEAM' });

    await stripeService.saveOrUpdateSubscription({ customer, sendWelcomeEmail: false });

    expect(mocks.upsertTeamWithBillingAccount).toHaveBeenCalledWith({
      userId: 'user_1',
      billingAccountCustomerId: 'cus_1',
      name: 'Acme Corp',
    });
    expect(mocks.customersUpdate).toHaveBeenCalledWith('cus_1', { metadata: { userId: 'user_1', teamId: 'team_new', type: 'TEAM' } });
    expect(mocks.updateTeamSubscriptionStateForCustomer).toHaveBeenCalledWith(expect.objectContaining({ teamId: 'team_new' }));
  });

  it('names the team from the subscription when the billing page sync creates it', async () => {
    mocks.customersRetrieve.mockResolvedValue(customerWithPlan('TEAM_MONTHLY', { metadata: { teamName: 'Acme Corp' } }));

    await stripeService.synchronizeStripeWithJetstreamUserIfRequired({ userId: 'user_1' });

    expect(mocks.upsertTeamWithBillingAccount).toHaveBeenCalledWith(expect.objectContaining({ name: 'Acme Corp' }));
  });

  it('creates the team from the billing page sync when the webhook was missed', async () => {
    const result = await stripeService.synchronizeStripeWithJetstreamUserIfRequired({ userId: 'user_1' });

    expect(mocks.upsertTeamWithBillingAccount).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user_1', billingAccountCustomerId: 'cus_1' }),
    );
    expect(result.success).toBe(true);
    // The team subscription must be recorded against the team, not the personal account
    expect(mocks.updateTeamSubscriptionStateForCustomer).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: 'team_new', customerId: 'cus_1' }),
    );
    expect(mocks.updateSubscriptionStateForCustomer).not.toHaveBeenCalled();
  });

  it('ignores team subscriptions from a customer that is not the team billing customer', async () => {
    // e.g. a Team checkout the buyer opened before accepting an invitation to an existing team
    mocks.createBillingAccountIfNotExists.mockResolvedValueOnce({ customerId: 'cus_team' });
    const customer = customerWithPlan('TEAM_MONTHLY', {}, { userId: 'user_1', teamId: 'team_1', type: 'TEAM' });

    await stripeService.saveOrUpdateSubscription({ customer, sendWelcomeEmail: false });

    expect(mocks.updateTeamSubscriptionStateForCustomer).not.toHaveBeenCalled();
  });

  it('binds the replacement customer of a team whose customer was deleted when the subscription webhook arrives first', async () => {
    // Checkout opened for team_1 created a fresh customer; checkout.session.completed has not run yet
    const customer = customerWithPlan('TEAM_MONTHLY', { metadata: { teamId: 'team_1' } }, { userId: 'user_1', type: 'TEAM' });

    await stripeService.saveOrUpdateSubscription({ customer, sendWelcomeEmail: false });

    expect(mocks.upsertTeamWithBillingAccount).toHaveBeenCalledWith(expect.objectContaining({ rebindCustomerForTeamId: 'team_1' }));
    expect(mocks.updateTeamSubscriptionStateForCustomer).toHaveBeenCalled();
    expect(mocks.updateSubscriptionStateForCustomer).not.toHaveBeenCalled();
  });

  describe('when the user already belongs to a team billed on another customer', () => {
    // e.g. the buyer opened a Team checkout before accepting an invitation to an existing team
    beforeEach(() => {
      mocks.upsertTeamWithBillingAccount.mockResolvedValue({ id: 'team_1', customerId: 'cus_team' });
    });
    afterEach(() => {
      mocks.upsertTeamWithBillingAccount.mockImplementation(async ({ billingAccountCustomerId }) => ({
        id: 'team_new',
        customerId: billingAccountCustomerId,
      }));
    });

    it('keeps the customer personal from the subscription webhook', async () => {
      const customer = customerWithPlan('TEAM_MONTHLY', {}, { userId: 'user_1', type: 'TEAM' });

      await stripeService.saveOrUpdateSubscription({ customer, sendWelcomeEmail: false });

      expect(mocks.customersUpdate).not.toHaveBeenCalledWith(
        'cus_1',
        expect.objectContaining({ metadata: expect.objectContaining({ type: 'TEAM' }) }),
      );
      expect(mocks.updateTeamSubscriptionStateForCustomer).not.toHaveBeenCalled();
      expect(mocks.updateSubscriptionStateForCustomer).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user_1', customerId: 'cus_1' }),
      );
    });

    it('does not sync the team from the billing page', async () => {
      await stripeService.synchronizeStripeWithJetstreamUserIfRequired({ userId: 'user_1' });

      expect(mocks.customersUpdate).not.toHaveBeenCalled();
      expect(mocks.updateTeamSubscriptionStateForCustomer).not.toHaveBeenCalled();
    });

    it('labels the customer personal when checkout completes', async () => {
      mocks.checkoutSessionsRetrieve.mockResolvedValue({
        id: 'cs_1',
        status: 'complete',
        customer: 'cus_1',
        client_reference_id: 'user_1',
        metadata: { userId: 'user_1', teamId: '', type: 'TEAM', teamName: 'Acme' },
        subscription: subscriptionWithPrice('TEAM_MONTHLY'),
        custom_fields: [],
      });

      const result = await stripeService.saveSubscriptionFromCompletedSession({ sessionId: 'cs_1' });

      expect(mocks.upsertTeamWithBillingAccount).toHaveBeenCalledWith(expect.objectContaining({ rebindCustomerForTeamId: undefined }));
      expect(mocks.upsertBillingAccount).toHaveBeenCalledWith({ userId: 'user_1', customerId: 'cus_1', canRepoint: true });
      expect(mocks.customersUpdate).toHaveBeenCalledWith('cus_1', { metadata: { userId: 'user_1', teamId: null, type: 'USER' } });
      expect(mocks.updateTeamSubscriptionStateForCustomer).not.toHaveBeenCalled();
      expect(result).toEqual({ userId: 'user_1', teamId: null, type: 'USER' });
    });
  });

  it('leaves a personal plan on the personal account', async () => {
    mocks.customersRetrieve.mockResolvedValue(customerWithPlan('PRO_MONTHLY'));
    // Disagreeing subscription counts force the sync to actually run
    mocks.findUserById.mockResolvedValue({
      id: 'user_1',
      billingAccount: { customerId: 'cus_1' },
      subscriptions: [],
      entitlements: { chromeExtension: true, googleDrive: true, desktop: true, recordSync: true },
    });

    await stripeService.synchronizeStripeWithJetstreamUserIfRequired({ userId: 'user_1' });

    expect(mocks.upsertTeamWithBillingAccount).not.toHaveBeenCalled();
    expect(mocks.updateSubscriptionStateForCustomer).toHaveBeenCalled();
  });
});

describe('customer metadata repair', () => {
  it('writes the user id and type back to a customer that is missing its user id', async () => {
    mocks.findBillingAccountByCustomerId.mockResolvedValue({ userId: 'user_1', customerId: 'cus_1' });

    await stripeService.saveOrUpdateSubscription({ customer: customerWithPlan('PRO_MONTHLY', undefined, {}), sendWelcomeEmail: false });

    expect(mocks.customersUpdate).toHaveBeenCalledWith('cus_1', { metadata: { userId: 'user_1', type: 'USER' } });
    expect(mocks.updateSubscriptionStateForCustomer).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user_1', customerId: 'cus_1' }),
    );
  });
});

describe('createCheckoutSession', () => {
  const user = { id: 'user_1', name: 'Ada', email: 'ada@example.com' };

  it('sends the purchased seat count with quantity adjustment disabled and the team name in session and subscription metadata', async () => {
    await stripeService.createCheckoutSession({
      user,
      priceId: 'price_TEAM_MONTHLY',
      mode: 'subscription',
      customerId: 'cus_1',
      type: 'TEAM',
      quantity: 7,
      teamName: 'Acme Corp',
    });

    expect(mocks.checkoutSessionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        line_items: [{ price: 'price_TEAM_MONTHLY', quantity: 7, adjustable_quantity: { enabled: false } }],
        customer: 'cus_1',
        metadata: { userId: 'user_1', teamId: null, type: 'TEAM', teamName: 'Acme Corp' },
        // The subscription webhook may create the team before the session completes
        subscription_data: { metadata: { teamName: 'Acme Corp' } },
      }),
    );
  });

  it('puts the team id on the subscription for an existing team so an early webhook can bind a replacement customer', async () => {
    await stripeService.createCheckoutSession({
      user,
      priceId: 'price_TEAM_MONTHLY',
      mode: 'subscription',
      customerId: 'cus_replacement',
      type: 'TEAM',
      teamId: 'team_1',
      quantity: 4,
    });

    expect(mocks.checkoutSessionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ subscription_data: { metadata: { teamId: 'team_1' } } }),
    );
  });

  it('defaults personal plans to a single unit with no team name', async () => {
    await stripeService.createCheckoutSession({
      user,
      priceId: 'price_PRO_MONTHLY',
      mode: 'subscription',
      customerId: 'cus_1',
      type: 'USER',
    });

    expect(mocks.checkoutSessionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        line_items: [{ price: 'price_PRO_MONTHLY', quantity: 1, adjustable_quantity: { enabled: false } }],
        metadata: { userId: 'user_1', teamId: null, type: 'USER', teamName: null },
      }),
    );
    expect(mocks.checkoutSessionsCreate).toHaveBeenCalledWith(expect.not.objectContaining({ subscription_data: expect.anything() }));
  });
});

describe('hasCurrentTeamPlanSubscription', () => {
  const customerWithSubscriptions = (...subscriptions: ReturnType<typeof subscriptionWithPrice>[]) =>
    ({ ...customerWithPlan('TEAM_MONTHLY'), subscriptions: { object: 'list', data: subscriptions } }) as unknown as LiveStripeCustomer;

  it.each(['active', 'trialing', 'incomplete', 'past_due', 'unpaid', 'paused'])(
    'counts a %s Team subscription as current so a second checkout is refused',
    (status) => {
      const customer = customerWithSubscriptions({ ...subscriptionWithPrice('TEAM_MONTHLY'), status });

      expect(stripeService.hasCurrentTeamPlanSubscription(customer)).toBe(true);
    },
  );

  it.each(['canceled', 'incomplete_expired'])('lets a team whose subscription is %s subscribe again', (status) => {
    const customer = customerWithSubscriptions({ ...subscriptionWithPrice('TEAM_MONTHLY'), status });

    expect(stripeService.hasCurrentTeamPlanSubscription(customer)).toBe(false);
  });

  it('ignores personal plan subscriptions', () => {
    expect(stripeService.hasCurrentTeamPlanSubscription(customerWithSubscriptions(subscriptionWithPrice('PRO_MONTHLY')))).toBe(false);
  });

  it('returns false for a customer with no subscriptions', () => {
    expect(stripeService.hasCurrentTeamPlanSubscription(customerWithSubscriptions())).toBe(false);
  });
});

describe('hasCurrentPersonalPlanSubscription', () => {
  const customerWithSubscriptions = (...subscriptions: ReturnType<typeof subscriptionWithPrice>[]) =>
    ({ ...customerWithPlan('PRO_MONTHLY'), subscriptions: { object: 'list', data: subscriptions } }) as unknown as LiveStripeCustomer;

  it.each(['active', 'trialing', 'incomplete', 'past_due', 'unpaid', 'paused'])(
    'counts a %s individual subscription as current so a second checkout is refused',
    (status) => {
      const customer = customerWithSubscriptions({ ...subscriptionWithPrice('PRO_ANNUAL'), status });

      expect(stripeService.hasCurrentPersonalPlanSubscription(customer)).toBe(true);
    },
  );

  it.each(['canceled', 'incomplete_expired'])('lets a user whose subscription is %s subscribe again', (status) => {
    const customer = customerWithSubscriptions({ ...subscriptionWithPrice('PRO_MONTHLY'), status });

    expect(stripeService.hasCurrentPersonalPlanSubscription(customer)).toBe(false);
  });

  it('counts a legacy price without a lookup key as an individual plan', () => {
    const subscription = subscriptionWithPrice('LEGACY');
    subscription.items.data[0].price.lookup_key = null as unknown as string;

    expect(stripeService.hasCurrentPersonalPlanSubscription(customerWithSubscriptions(subscription))).toBe(true);
  });

  it('ignores team plan subscriptions', () => {
    expect(stripeService.hasCurrentPersonalPlanSubscription(customerWithSubscriptions(subscriptionWithPrice('TEAM_MONTHLY')))).toBe(false);
  });

  it('returns false for a customer with no subscriptions', () => {
    expect(stripeService.hasCurrentPersonalPlanSubscription(customerWithSubscriptions())).toBe(false);
  });
});

describe('fetchPrices', () => {
  it('expands product and tiers so the checkout seat picker can price seats from Stripe data', async () => {
    mocks.pricesList.mockResolvedValue({
      data: STRIPE_PRICE_KEYS.map((key) => ({
        id: `price_${key}`,
        lookup_key: key,
        billing_scheme: 'tiered',
        recurring: { interval: key.endsWith('ANNUAL') ? 'year' : 'month' },
        unit_amount: null,
        tiers_mode: 'volume',
        tiers: VOLUME_TIERS,
        product: { id: 'prod_1', name: 'Team', description: null, images: [] },
      })),
    });

    const prices = await stripeService.fetchPrices({ lookupKeys: STRIPE_PRICE_KEYS });

    expect(mocks.pricesList).toHaveBeenCalledWith(expect.objectContaining({ expand: ['data.product', 'data.tiers'] }));
    expect(prices.TEAM_MONTHLY.tiers).toEqual([
      { upTo: 10, unitAmount: 25, flatAmount: null },
      { upTo: null, unitAmount: 20, flatAmount: null },
    ]);
  });
});

describe('resolveTeamSeatState', () => {
  it('returns null when the customer has no team item', async () => {
    expect(await stripeSeatsService.resolveTeamSeatState(asSubscriptions(subscriptionWithPrice('PRO_MONTHLY')))).toBeNull();
    expect(mocks.pricesRetrieve).not.toHaveBeenCalled();
  });

  it('resolves a current volume price: no included seats, quantity is the seat count', async () => {
    mocks.pricesRetrieve.mockResolvedValue({ id: 'price_TEAM_MONTHLY', tiers: VOLUME_TIERS });

    const state = await stripeSeatsService.resolveTeamSeatState(
      asSubscriptions(subscriptionWithPrice('TEAM_MONTHLY', { quantity: 6, billingScheme: 'tiered' })),
    );

    expect(mocks.pricesRetrieve).toHaveBeenCalledWith('price_TEAM_MONTHLY', { expand: ['tiers'] });
    expect(state).toEqual({
      subscriptionItemId: 'si_1',
      quantity: 6,
      includedSeats: 0,
      periodEnd: fromUnixTime(PERIOD_END),
      pending: null,
      foreignScheduleId: null,
    });
  });

  it('resolves a legacy graduated price whose flat first tier includes five seats', async () => {
    mocks.pricesRetrieve.mockResolvedValue({ id: 'price_TEAM_MONTHLY', tiers: LEGACY_GRADUATED_TIERS });

    const state = await stripeSeatsService.resolveTeamSeatState(
      asSubscriptions(subscriptionWithPrice('TEAM_MONTHLY', { quantity: 1, billingScheme: 'tiered' })),
    );

    expect(state).toEqual(expect.objectContaining({ quantity: 1, includedSeats: 5 }));
  });

  it('fails the sync when a tiered price comes back without a tier table', async () => {
    mocks.pricesRetrieve.mockResolvedValue({ id: 'price_TEAM_MONTHLY', tiers: undefined });

    await expect(
      stripeSeatsService.resolveTeamSeatState(
        asSubscriptions(subscriptionWithPrice('TEAM_MONTHLY', { quantity: 1, billingScheme: 'tiered' })),
      ),
    ).rejects.toThrow(/no tier table/);
  });

  it('skips the tier lookup for per-unit prices', async () => {
    const state = await stripeSeatsService.resolveTeamSeatState(asSubscriptions(subscriptionWithPrice('TEAM_MONTHLY', { quantity: 3 })));

    expect(mocks.pricesRetrieve).not.toHaveBeenCalled();
    expect(state).toEqual(expect.objectContaining({ quantity: 3, includedSeats: 0 }));
  });

  it('reads a pending decrease from the second phase of a Jetstream seat schedule', async () => {
    const phaseTwoStart = NOW_SECONDS + 10 * 24 * 3600;
    mocks.schedulesRetrieve.mockResolvedValue(seatDecreaseSchedule({ phaseTwoStart }));

    const state = await stripeSeatsService.resolveTeamSeatState(
      asSubscriptions(subscriptionWithPrice('TEAM_MONTHLY', { quantity: 5, schedule: 'sub_sched_1' })),
    );

    expect(mocks.schedulesRetrieve).toHaveBeenCalledWith('sub_sched_1');
    expect(state?.pending).toEqual({ quantity: 3, effectiveAt: fromUnixTime(phaseTwoStart), scheduleId: 'sub_sched_1' });
    expect(state?.foreignScheduleId).toBeNull();
    expect(mocks.schedulesRelease).not.toHaveBeenCalled();
  });

  it('releases a Jetstream seat schedule whose second phase has already started and reports no pending decrease', async () => {
    mocks.schedulesRetrieve.mockResolvedValue(seatDecreaseSchedule({ phaseTwoStart: NOW_SECONDS - 60 }));

    const state = await stripeSeatsService.resolveTeamSeatState(
      asSubscriptions(subscriptionWithPrice('TEAM_MONTHLY', { quantity: 3, schedule: 'sub_sched_1' })),
    );

    expect(mocks.schedulesRelease).toHaveBeenCalledWith('sub_sched_1');
    expect(mocks.schedulesCancel).not.toHaveBeenCalled();
    expect(state).toEqual(expect.objectContaining({ quantity: 3, pending: null, foreignScheduleId: null }));
  });

  it('keeps the decrease pending past its start date until Stripe has moved the schedule into phase two', async () => {
    const phaseTwoStart = NOW_SECONDS - 60;
    mocks.schedulesRetrieve.mockResolvedValue(seatDecreaseSchedule({ phaseTwoStart, currentPhaseStart: phaseTwoStart - 30 * 24 * 3600 }));

    const state = await stripeSeatsService.resolveTeamSeatState(
      asSubscriptions(subscriptionWithPrice('TEAM_MONTHLY', { quantity: 5, schedule: 'sub_sched_1' })),
    );

    expect(mocks.schedulesRelease).not.toHaveBeenCalled();
    expect(state?.pending).toEqual({ quantity: 3, effectiveAt: fromUnixTime(phaseTwoStart), scheduleId: 'sub_sched_1' });
  });

  it('treats a Jetstream seat schedule whose target cannot be read as foreign', async () => {
    const schedule = seatDecreaseSchedule({ metadata: { type: 'SEAT_DECREASE', teamId: 'team_1' } });
    schedule.phases[1].items = [{ price: 'price_OTHER', quantity: 3 }];
    mocks.schedulesRetrieve.mockResolvedValue(schedule);

    const state = await stripeSeatsService.resolveTeamSeatState(
      asSubscriptions(subscriptionWithPrice('TEAM_MONTHLY', { quantity: 5, schedule: 'sub_sched_1' })),
    );

    expect(state).toEqual(expect.objectContaining({ pending: null, foreignScheduleId: 'sub_sched_1' }));
    expect(mocks.schedulesRelease).not.toHaveBeenCalled();
  });

  it('still resolves the state when releasing an applied schedule fails', async () => {
    mocks.schedulesRetrieve.mockResolvedValue(seatDecreaseSchedule({ phaseTwoStart: NOW_SECONDS - 60 }));
    mocks.schedulesRelease.mockRejectedValueOnce(new Error('stripe down'));

    const state = await stripeSeatsService.resolveTeamSeatState(
      asSubscriptions(subscriptionWithPrice('TEAM_MONTHLY', { quantity: 3, schedule: 'sub_sched_1' })),
    );

    expect(state?.pending).toBeNull();
  });

  it('flags a schedule Jetstream did not create as foreign without touching it', async () => {
    mocks.schedulesRetrieve.mockResolvedValue(seatDecreaseSchedule({ metadata: { source: 'dashboard' } }));

    const state = await stripeSeatsService.resolveTeamSeatState(
      asSubscriptions(subscriptionWithPrice('TEAM_MONTHLY', { quantity: 5, schedule: 'sub_sched_other' })),
    );

    expect(state).toEqual(expect.objectContaining({ pending: null, foreignScheduleId: 'sub_sched_1' }));
    expect(mocks.schedulesRelease).not.toHaveBeenCalled();
  });

  it('ignores a Jetstream seat schedule that is no longer active', async () => {
    mocks.schedulesRetrieve.mockResolvedValue(seatDecreaseSchedule({ status: 'released' }));

    const state = await stripeSeatsService.resolveTeamSeatState(
      asSubscriptions(subscriptionWithPrice('TEAM_MONTHLY', { quantity: 5, schedule: 'sub_sched_1' })),
    );

    expect(state).toEqual(expect.objectContaining({ pending: null, foreignScheduleId: null }));
    expect(mocks.schedulesRelease).not.toHaveBeenCalled();
  });
});

describe('previewTeamSeatChange', () => {
  it('previews the recurring total without prorations and the amount due now with them', async () => {
    mocks.invoicesCreatePreview.mockResolvedValueOnce({ amount_due: 20000, lines: { data: [] } }).mockResolvedValueOnce({
      amount_due: 99999,
      lines: {
        data: [
          { amount: -4000, parent: { subscription_item_details: { proration: true } } },
          { amount: 9000, parent: { subscription_item_details: { proration: true } } },
          { amount: 20000, parent: { subscription_item_details: { proration: false } } },
        ],
      },
    });

    const result = await stripeSeatsService.previewTeamSeatChange({
      customerId: 'cus_1',
      subscriptionId: 'sub_1',
      subscriptionItemId: 'si_1',
      quantity: 8,
      prorationDate: 1_760_500_000,
    });

    expect(mocks.invoicesCreatePreview).toHaveBeenNthCalledWith(1, {
      customer: 'cus_1',
      subscription: 'sub_1',
      subscription_details: { items: [{ id: 'si_1', quantity: 8 }], proration_behavior: 'none' },
    });
    expect(mocks.invoicesCreatePreview).toHaveBeenNthCalledWith(2, {
      customer: 'cus_1',
      subscription: 'sub_1',
      subscription_details: { items: [{ id: 'si_1', quantity: 8 }], proration_behavior: 'always_invoice', proration_date: 1_760_500_000 },
    });
    expect(result).toEqual({ nextInvoiceAmount: 200, amountDueNow: 50 });
  });

  it('only previews the recurring total when there is no proration date (decreases and cancellations)', async () => {
    mocks.invoicesCreatePreview.mockResolvedValue({ amount_due: 7500, lines: { data: [] } });

    const result = await stripeSeatsService.previewTeamSeatChange({
      customerId: 'cus_1',
      subscriptionId: 'sub_1',
      subscriptionItemId: 'si_1',
      quantity: 3,
      prorationDate: null,
    });

    expect(mocks.invoicesCreatePreview).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ nextInvoiceAmount: 75, amountDueNow: 0 });
  });
});

describe('commitTeamSeatIncrease', () => {
  it('updates the item with an immediate prorated invoice that fails atomically on declined payment', async () => {
    await stripeSeatsService.commitTeamSeatIncrease({ subscriptionItemId: 'si_1', quantity: 8, prorationDate: 1_760_500_000 });

    expect(mocks.subscriptionItemsUpdate).toHaveBeenCalledWith('si_1', {
      quantity: 8,
      proration_behavior: 'always_invoice',
      proration_date: 1_760_500_000,
      payment_behavior: 'error_if_incomplete',
    });
  });
});

describe('scheduleTeamSeatDecrease', () => {
  it('migrates the subscription onto a schedule and sends the exact two-phase update', async () => {
    mocks.schedulesCreate.mockResolvedValue({
      id: 'sub_sched_new',
      phases: [
        {
          start_date: PERIOD_START,
          end_date: PERIOD_END,
          items: [{ price: { id: 'price_TEAM_MONTHLY' }, quantity: 5 }],
          discounts: [{ coupon: 'coupon_1', discount: 'di_1', promotion_code: null }],
        },
      ],
    });
    mocks.schedulesUpdate.mockResolvedValue({ id: 'sub_sched_new' });
    const [subscription] = asSubscriptions(subscriptionWithPrice('TEAM_MONTHLY', { quantity: 5 }));

    const schedule = await stripeSeatsService.scheduleTeamSeatDecrease({
      teamId: 'team_1',
      subscription,
      item: subscription.items.data[0],
      quantity: 3,
    });

    expect(mocks.schedulesCreate).toHaveBeenCalledWith({ from_subscription: 'sub_1' });
    expect(mocks.schedulesUpdate).toHaveBeenCalledWith('sub_sched_new', {
      end_behavior: 'release',
      metadata: { type: 'SEAT_DECREASE', teamId: 'team_1', seats: '3' },
      proration_behavior: 'none',
      phases: [
        {
          start_date: PERIOD_START,
          end_date: PERIOD_END,
          items: [{ price: 'price_TEAM_MONTHLY', quantity: 5 }],
          discounts: [{ discount: 'di_1' }],
        },
        {
          items: [{ price: 'price_TEAM_MONTHLY', quantity: 3 }],
          duration: { interval: 'month', interval_count: 1 },
          proration_behavior: 'none',
          discounts: [{ discount: 'di_1' }],
        },
      ],
    });
    expect(mocks.schedulesCancel).not.toHaveBeenCalled();
    expect(schedule.id).toBe('sub_sched_new');
  });
});

describe('releaseTeamSeatSchedule', () => {
  it('releases the schedule', async () => {
    await stripeSeatsService.releaseTeamSeatSchedule('sub_sched_1');

    expect(mocks.schedulesRelease).toHaveBeenCalledWith('sub_sched_1');
    expect(mocks.schedulesCancel).not.toHaveBeenCalled();
  });

  it('treats an already-released schedule (invalid request) as done', async () => {
    mocks.schedulesRelease.mockRejectedValueOnce({ type: 'StripeInvalidRequestError', message: 'not active' });

    await expect(stripeSeatsService.releaseTeamSeatSchedule('sub_sched_1')).resolves.toBeUndefined();
  });

  it('rethrows other failures', async () => {
    mocks.schedulesRelease.mockRejectedValueOnce(new Error('network'));

    await expect(stripeSeatsService.releaseTeamSeatSchedule('sub_sched_1')).rejects.toThrow('network');
  });
});

describe('fetchLatestInvoiceForSubscription', () => {
  it('returns the newest invoice on the subscription in dollars', async () => {
    mocks.invoicesList.mockResolvedValue({
      data: [{ id: 'in_1', status: 'paid', amount_due: 5000, hosted_invoice_url: 'https://invoice.stripe.com/in_1' }],
    });

    const invoice = await stripeSeatsService.fetchLatestInvoiceForSubscription('sub_1');

    expect(mocks.invoicesList).toHaveBeenCalledWith({ subscription: 'sub_1', limit: 1 });
    expect(invoice).toEqual({ id: 'in_1', status: 'paid', amountDue: 50, hostedInvoiceUrl: 'https://invoice.stripe.com/in_1' });
  });

  it('returns null when the subscription has no invoice yet', async () => {
    mocks.invoicesList.mockResolvedValue({ data: [] });

    expect(await stripeSeatsService.fetchLatestInvoiceForSubscription('sub_1')).toBeNull();
  });
});

describe('seat state synchronization', () => {
  it('passes the resolved seat state to the team subscription writer from the webhook path', async () => {
    await stripeService.saveOrUpdateSubscription({ customer: customerWithPlan('TEAM_MONTHLY', { quantity: 4 }), sendWelcomeEmail: false });

    expect(mocks.updateTeamSubscriptionStateForCustomer).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: 'team_new',
        seatState: {
          subscriptionItemId: 'si_1',
          quantity: 4,
          includedSeats: 0,
          periodEnd: fromUnixTime(PERIOD_END),
          pending: null,
          foreignScheduleId: null,
        },
      }),
    );
  });

  it('syncs entitlements from the webhook path for a customer linked to a team after its subscription started', async () => {
    // No entitlement summary event follows the link, so the subscription webhook is the only chance to pick them up
    mocks.activeEntitlementsList.mockResolvedValueOnce({ data: [{ lookup_key: 'chromeExtension' }, { lookup_key: 'desktop' }] });
    const customer = customerWithPlan('TEAM_MONTHLY', undefined, { teamId: 'team_1', type: 'TEAM' });

    await stripeService.saveOrUpdateSubscription({ customer, sendWelcomeEmail: false });

    expect(mocks.activeEntitlementsList).toHaveBeenCalledWith({ customer: 'cus_1' });
    expect(mocks.updateTeamEntitlements).toHaveBeenCalledWith(
      'cus_1',
      {
        chromeExtension: true,
        desktop: true,
        analysisTools: true,
        googleDrive: false,
        recordSync: false,
        salesforceCanvas: false,
      },
      mocks.transaction,
    );
  });

  it('keeps provisioned entitlements while a fixed-seat team waits for its subscription to start', async () => {
    // A future-start subscription schedule has no subscription yet, but its schedule events still run the sync
    const customer = {
      ...customerWithPlan('TEAM_MONTHLY', undefined, { teamId: 'team_1', type: 'TEAM' }),
      subscriptions: { object: 'list', data: [] },
    } as unknown as StripeCustomer;

    await stripeService.saveOrUpdateSubscription({ customer, sendWelcomeEmail: false });

    expect(mocks.updateTeamSubscriptionStateForCustomer).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: 'team_1', subscriptions: [] }),
    );
    expect(mocks.activeEntitlementsList).not.toHaveBeenCalled();
    expect(mocks.updateTeamEntitlements).not.toHaveBeenCalled();
  });

  it('leaves revoking an ended subscription to the entitlement summary event', async () => {
    const teamMetadata = { teamId: 'team_1', type: 'TEAM' };
    const endedCustomer = {
      ...customerWithPlan('TEAM_MONTHLY', undefined, teamMetadata),
      subscriptions: { object: 'list', data: [{ ...subscriptionWithPrice('TEAM_MONTHLY'), status: 'canceled' }] },
    } as unknown as StripeCustomer;

    await stripeService.saveOrUpdateSubscription({ customer: endedCustomer, sendWelcomeEmail: false });
    expect(mocks.updateTeamEntitlements).not.toHaveBeenCalled();

    // Stripe fires the summary event whenever active entitlements change, including when a subscription ends
    mocks.webhooksConstructEvent.mockReturnValue({
      id: 'evt_1',
      type: 'entitlements.active_entitlement_summary.updated',
      data: { object: { customer: 'cus_1', entitlements: { data: [] } } },
    });
    mocks.activeEntitlementsList.mockResolvedValue({ data: [] });
    await stripeService.handleStripeWebhook({ signature: 'sig', payload: '{}' });

    expect(mocks.updateTeamEntitlements).toHaveBeenCalledWith(
      'cus_1',
      {
        chromeExtension: false,
        desktop: false,
        analysisTools: false,
        googleDrive: false,
        recordSync: false,
        salesforceCanvas: false,
      },
      mocks.transaction,
    );
  });

  it('re-synchronizes the team when only the seat mirror has drifted', async () => {
    mocks.findTeamSubscriptions.mockResolvedValue([{ status: 'ACTIVE' }]);
    mocks.findTeamEntitlements.mockResolvedValue({ chromeExtension: true, googleDrive: true, desktop: true, recordSync: true });
    mocks.isTeamSeatStateInSync.mockReturnValue(false);

    const result = await stripeService.synchronizeStripeWithJetstreamTeamIfRequired({ teamId: 'team_new' });

    expect(mocks.isTeamSeatStateInSync).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: 'cus_1' }),
      expect.objectContaining({ subscriptionItemId: 'si_1', quantity: 1 }),
    );
    expect(result).toEqual(expect.objectContaining({ success: true, didUpdate: true }));
    expect(mocks.updateTeamSubscriptionStateForCustomer).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: 'team_new', seatState: expect.objectContaining({ subscriptionItemId: 'si_1' }) }),
    );
  });

  it('reports nothing to do when items, entitlements and seat state all match', async () => {
    mocks.findTeamSubscriptions.mockResolvedValue([{ status: 'ACTIVE' }]);
    mocks.findTeamEntitlements.mockResolvedValue({ chromeExtension: true, googleDrive: true, desktop: true, recordSync: true });

    const result = await stripeService.synchronizeStripeWithJetstreamTeamIfRequired({ teamId: 'team_new' });

    expect(result).toEqual(expect.objectContaining({ success: true, didUpdate: false }));
    expect(mocks.updateTeamSubscriptionStateForCustomer).not.toHaveBeenCalled();
  });

  it('skips the seat comparison for manual-billing teams through the db helper contract', async () => {
    mocks.getTeamBillingAccountForSeats.mockResolvedValue({
      id: 'team_new',
      billingStatus: 'MANUAL',
      billingAccount: { customerId: 'cus_1', manualBilling: true, licenseCountLimit: 50 },
    });
    mocks.findTeamSubscriptions.mockResolvedValue([{ status: 'ACTIVE' }]);
    mocks.findTeamEntitlements.mockResolvedValue({ chromeExtension: true, googleDrive: true, desktop: true, recordSync: true });

    await stripeService.synchronizeStripeWithJetstreamTeamIfRequired({ teamId: 'team_new' });

    expect(mocks.isTeamSeatStateInSync).toHaveBeenCalledWith(expect.objectContaining({ manualBilling: true }), expect.anything());
  });
});

describe('handleStripeWebhook', () => {
  it('acknowledges a replayed personal checkout after the customer is claimed by a team and leaves billing untouched', async () => {
    vi.mocked(assertStripeCustomerOwner).mockRejectedValueOnce(new StripeCustomerOwnershipError());
    mocks.webhooksConstructEvent.mockReturnValue({ id: 'evt_1', type: 'checkout.session.completed', data: { object: { id: 'cs_1' } } });
    mocks.checkoutSessionsRetrieve.mockResolvedValue({
      id: 'cs_1',
      status: 'complete',
      customer: 'cus_1',
      client_reference_id: 'user_1',
      metadata: { userId: 'user_1', type: 'USER' },
      subscription: subscriptionWithPrice('PRO_MONTHLY'),
      custom_fields: [],
    });
    await expect(stripeService.handleStripeWebhook({ signature: 'sig', payload: '{}' })).resolves.toBeUndefined();
    expect(assertStripeCustomerOwner).toHaveBeenCalledWith('cus_1', { userId: 'user_1' }, { allowUnclaimed: true });
    expect(logger.error).toHaveBeenCalled();
    expect(mocks.upsertBillingAccount).not.toHaveBeenCalled();
    expect(mocks.customersUpdate).not.toHaveBeenCalled();
    expect(mocks.updateSubscriptionStateForCustomer).not.toHaveBeenCalled();
    expect(mocks.updateTeamSubscriptionStateForCustomer).not.toHaveBeenCalled();
  });

  it.each([
    'subscription_schedule.updated',
    'subscription_schedule.released',
    'subscription_schedule.completed',
    'subscription_schedule.canceled',
    'subscription_schedule.aborted',
  ])('re-fetches the customer and synchronizes on %s', async (eventType) => {
    mocks.webhooksConstructEvent.mockReturnValue({
      id: 'evt_1',
      type: eventType,
      data: { object: { id: 'sub_sched_1', customer: 'cus_1' } },
    });

    await stripeService.handleStripeWebhook({ signature: 'sig', payload: '{}' });

    expect(mocks.customersRetrieve).toHaveBeenCalledWith('cus_1', { expand: ['subscriptions'] });
    expect(mocks.updateTeamSubscriptionStateForCustomer).toHaveBeenCalled();
  });

  it('applies the entitlements Stripe reports now instead of the list embedded in a delayed event', async () => {
    mocks.webhooksConstructEvent.mockReturnValue({
      id: 'evt_1',
      type: 'entitlements.active_entitlement_summary.updated',
      data: { object: { customer: 'cus_1', entitlements: { data: [{ lookup_key: 'googleDrive' }] } } },
    });
    mocks.activeEntitlementsList.mockResolvedValue({ data: [] });

    await stripeService.handleStripeWebhook({ signature: 'sig', payload: '{}' });

    expect(mocks.activeEntitlementsList).toHaveBeenCalledWith({ customer: 'cus_1' });
    expect(mocks.updateTeamEntitlements).toHaveBeenCalledWith('cus_1', expect.objectContaining({ googleDrive: false }), mocks.transaction);
  });

  it('resolves an expanded customer object on schedule events', async () => {
    mocks.webhooksConstructEvent.mockReturnValue({
      id: 'evt_1',
      type: 'subscription_schedule.released',
      data: { object: { id: 'sub_sched_1', customer: { id: 'cus_1' } } },
    });

    await stripeService.handleStripeWebhook({ signature: 'sig', payload: '{}' });

    expect(mocks.customersRetrieve).toHaveBeenCalledWith('cus_1', { expand: ['subscriptions'] });
  });
});

describe('handleStripeEventNotification', () => {
  const customerRelatedObject = { id: 'cus_1', type: 'customer', url: '/v1/customers/cus_1' };

  it('verifies the payload against the thin event signing secret', async () => {
    mocks.parseEventNotification.mockReturnValue({ id: 'evt_1', type: 'v1.invoice.paid' });

    await stripeService.handleStripeEventNotification({ signature: 'sig', payload: '{}' });

    expect(mocks.parseEventNotification).toHaveBeenCalledWith('{}', 'sig', 'whsec_thin');
    expect(mocks.customersRetrieve).not.toHaveBeenCalled();
  });

  it.each([
    'v1.customer.subscription.created',
    'v1.customer.subscription.deleted',
    'v1.customer.subscription.paused',
    'v1.customer.subscription.resumed',
    'v1.customer.subscription.updated',
    'v1.subscription_schedule.updated',
    'v1.subscription_schedule.released',
    'v1.subscription_schedule.completed',
    'v1.subscription_schedule.canceled',
    'v1.subscription_schedule.aborted',
  ])('reads the customer from the related object and synchronizes on %s', async (eventType) => {
    mocks.parseEventNotification.mockReturnValue({
      id: 'evt_1',
      type: eventType,
      fetchRelatedObject: vi.fn(async () => ({ id: 'related_1', customer: 'cus_1' })),
    });

    await stripeService.handleStripeEventNotification({ signature: 'sig', payload: '{}' });

    expect(mocks.customersRetrieve).toHaveBeenCalledWith('cus_1', { expand: ['subscriptions'] });
    expect(mocks.updateTeamSubscriptionStateForCustomer).toHaveBeenCalled();
  });

  it('resolves an expanded customer on the related object', async () => {
    mocks.parseEventNotification.mockReturnValue({
      id: 'evt_1',
      type: 'v1.subscription_schedule.released',
      fetchRelatedObject: vi.fn(async () => ({ id: 'sub_sched_1', customer: { id: 'cus_1' } })),
    });

    await stripeService.handleStripeEventNotification({ signature: 'sig', payload: '{}' });

    expect(mocks.customersRetrieve).toHaveBeenCalledWith('cus_1', { expand: ['subscriptions'] });
  });

  it('saves the subscription from the completed checkout session named by the event', async () => {
    mocks.parseEventNotification.mockReturnValue({
      id: 'evt_1',
      type: 'v1.checkout.session.completed',
      related_object: { id: 'cs_1', type: 'checkout.session', url: '/v1/checkout/sessions/cs_1' },
    });
    mocks.checkoutSessionsRetrieve.mockResolvedValue({
      id: 'cs_1',
      status: 'complete',
      customer: 'cus_1',
      client_reference_id: 'user_1',
      metadata: { userId: 'user_1', type: 'USER' },
      subscription: subscriptionWithPrice('PRO_MONTHLY'),
      custom_fields: [],
    });

    await stripeService.handleStripeEventNotification({ signature: 'sig', payload: '{}' });

    expect(mocks.checkoutSessionsRetrieve).toHaveBeenCalledWith('cs_1', { expand: ['customer', 'subscription'] });
    expect(mocks.upsertBillingAccount).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user_1', customerId: 'cus_1' }));
  });

  it("lists the customer's entitlements when the entitlement summary changes", async () => {
    mocks.parseEventNotification.mockReturnValue({
      id: 'evt_1',
      type: 'v1.entitlements.active_entitlement_summary.updated',
      related_object: customerRelatedObject,
    });
    mocks.activeEntitlementsList.mockResolvedValue({ data: [{ lookup_key: 'googleDrive' }] });

    await stripeService.handleStripeEventNotification({ signature: 'sig', payload: '{}' });

    expect(mocks.activeEntitlementsList).toHaveBeenCalledWith({ customer: 'cus_1' });
    expect(mocks.updateTeamEntitlements).toHaveBeenCalledWith('cus_1', expect.objectContaining({ googleDrive: true }), mocks.transaction);
  });

  it('clears the entitlements of a customer that was deleted in Stripe', async () => {
    mocks.parseEventNotification.mockReturnValue({
      id: 'evt_1',
      type: 'v1.entitlements.active_entitlement_summary.updated',
      related_object: customerRelatedObject,
    });
    mocks.activeEntitlementsList.mockRejectedValue({ type: 'StripeInvalidRequestError', code: 'resource_missing' });

    await stripeService.handleStripeEventNotification({ signature: 'sig', payload: '{}' });

    expect(mocks.updateTeamEntitlements).toHaveBeenCalledWith('cus_1', expect.objectContaining({ googleDrive: false }), mocks.transaction);
  });

  it('rejects an entitlement summary event without a customer so Stripe retries it', async () => {
    mocks.parseEventNotification.mockReturnValue({ id: 'evt_1', type: 'v1.entitlements.active_entitlement_summary.updated' });

    await expect(stripeService.handleStripeEventNotification({ signature: 'sig', payload: '{}' })).rejects.toThrow();
    expect(mocks.activeEntitlementsList).not.toHaveBeenCalled();
  });

  it('acknowledges an event for a customer whose ownership conflicts', async () => {
    vi.mocked(assertStripeCustomerOwner).mockRejectedValueOnce(new StripeCustomerOwnershipError());
    mocks.parseEventNotification.mockReturnValue({
      id: 'evt_1',
      type: 'v1.checkout.session.completed',
      related_object: { id: 'cs_1', type: 'checkout.session', url: '/v1/checkout/sessions/cs_1' },
    });
    mocks.checkoutSessionsRetrieve.mockResolvedValue({
      id: 'cs_1',
      status: 'complete',
      customer: 'cus_1',
      client_reference_id: 'user_1',
      metadata: { userId: 'user_1', type: 'USER' },
      subscription: subscriptionWithPrice('PRO_MONTHLY'),
      custom_fields: [],
    });

    await expect(stripeService.handleStripeEventNotification({ signature: 'sig', payload: '{}' })).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
    expect(mocks.updateSubscriptionStateForCustomer).not.toHaveBeenCalled();
  });
});
