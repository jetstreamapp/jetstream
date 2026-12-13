#!/usr/bin/env node
/**
 * Create (or update) the Stripe event destination that delivers thin events to `/webhook/stripe/thin`.
 *
 * Thin payloads are unversioned, so this destination never has to be recreated when the Stripe API version
 * or SDK is upgraded. The signing secret it prints is the value of STRIPE_THIN_WEBHOOK_SECRET.
 *
 * Uses STRIPE_API_KEY from the environment (.env is loaded), so the key decides sandbox vs live.
 *
 *   node scripts/stripe-create-thin-event-destination.mjs --url https://getjetstream.app/webhook/stripe/thin
 *   node scripts/stripe-create-thin-event-destination.mjs --url <url> --disabled   # create without delivering yet
 */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import Stripe from 'stripe';

// Keep in sync with the event types handled by `handleStripeEventNotification` in apps/api stripe.service.ts
const ENABLED_EVENTS = [
  'v1.checkout.session.completed',
  'v1.customer.subscription.created',
  'v1.customer.subscription.deleted',
  'v1.customer.subscription.paused',
  'v1.customer.subscription.resumed',
  'v1.customer.subscription.updated',
  'v1.entitlements.active_entitlement_summary.updated',
  'v1.subscription_schedule.aborted',
  'v1.subscription_schedule.canceled',
  'v1.subscription_schedule.completed',
  'v1.subscription_schedule.released',
  'v1.subscription_schedule.updated',
];

const DESTINATION_NAME = 'Jetstream thin events';

const { values: args } = parseArgs({
  options: {
    url: { type: 'string' },
    disabled: { type: 'boolean', default: false },
  },
});

const stripeKey = process.env.STRIPE_API_KEY;

if (!stripeKey) {
  throw new Error('No STRIPE_API_KEY found in env vars');
}

if (!args.url || !URL.canParse(args.url) || !args.url.endsWith('/webhook/stripe/thin')) {
  throw new Error('Pass --url with the full receiver url, e.g. --url https://getjetstream.app/webhook/stripe/thin');
}

const stripe = new Stripe(stripeKey);

async function findExistingDestination(url) {
  for await (const destination of stripe.v2.core.eventDestinations.list({ include: ['webhook_endpoint.url'] })) {
    if (destination.event_payload === 'thin' && destination.webhook_endpoint?.url === url) {
      return destination;
    }
  }
  return null;
}

async function run() {
  const mode = stripeKey.startsWith('sk_live_') || stripeKey.startsWith('rk_live_') ? 'LIVE' : 'sandbox';
  console.log(`Configuring the thin event destination for ${args.url} (${mode})`);

  const existingDestination = await findExistingDestination(args.url);

  if (existingDestination) {
    const destination = await stripe.v2.core.eventDestinations.update(existingDestination.id, { enabled_events: ENABLED_EVENTS });
    console.log(`Updated the subscribed events on ${destination.id} (status: ${destination.status})`);
    console.log('The signing secret is unchanged; reveal it in the Stripe dashboard if STRIPE_THIN_WEBHOOK_SECRET is not set yet.');
    return;
  }

  let destination = await stripe.v2.core.eventDestinations.create({
    name: DESTINATION_NAME,
    description: 'Thin events for billing sync (subscriptions, checkout, seat schedules, entitlements)',
    type: 'webhook_endpoint',
    event_payload: 'thin',
    enabled_events: ENABLED_EVENTS,
    webhook_endpoint: { url: args.url },
    include: ['webhook_endpoint.signing_secret'],
  });
  const signingSecret = destination.webhook_endpoint?.signing_secret;

  if (args.disabled) {
    destination = await stripe.v2.core.eventDestinations.disable(destination.id);
  }

  console.log(`Created ${destination.id} (status: ${destination.status})`);
  console.log(`STRIPE_THIN_WEBHOOK_SECRET=${signingSecret}`);
  if (args.disabled) {
    console.log('Set the secret on the server, then enable the destination in the Stripe dashboard to start delivery.');
  }
}

await run();
