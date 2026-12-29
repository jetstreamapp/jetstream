import type { EngineContext } from './context';
import type { Ledger, LedgerBatch, ServerMs } from './types';

/**
 * The only place that knows about clocks. Lost requests and later edits are recognised by the dates Salesforce puts on
 * records, and the clock of this device can be wrong or be changed at any moment, so it is never compared with those:
 *
 * - `ServerMs` is a time on the clock of the target org. Every stored time that is compared with something is one. They
 *   only come from here: from a date Salesforce sent, or from `now()` once the clock of the org is known.
 * - `Moment` is a time on the clock of this page (`performance.now()`), which nobody can set. It gives durations, and a
 *   `ServerMs` as soon as the clock of the org is known.
 * - Dates of this device (`sentAt`, `settledAt`, `startedLoadAt`, ...) are there to be shown and for the order of batches.
 *
 * What the time in the org was can be unknown, which is `undefined`. Then undo keeps a record rather than deleting it,
 * and nothing is sent again.
 */

/** A `ServerMs` from this device is at most this far off. Less certain measurements are not used. */
export const CLOCK_TOLERANCE_MS = 10 * 1000;
/** The clock of the device moved, or the device was asleep, when the two clocks drift further apart than this */
const MAX_DRIFT_MS = 5000;
/** How long to go without asking again when the org did not say what time it is */
const ASK_AGAIN_MS = 60 * 1000;
/** How long a measurement is relied on when the org can be asked again */
const MEASUREMENT_VALID_MS = 5 * 60 * 1000;

export interface Moment {
  monotonicMs: number;
  /** What the clock of the device read when the one of the page started, which changes when somebody sets it */
  origin: number;
  serverMs?: ServerMs;
}

interface KnownClock {
  /** Clock of the org minus the clock of the page */
  offsetMs: number;
  origin: number;
  measured: Pick<Moment, 'monotonicMs'>;
}

/** What is only true for this page, so it is not stored */
interface PageClock {
  known?: KnownClock;
  askedAt?: number;
  /** Batch Id -> when this page sent it */
  sent: Map<string, Moment>;
  /** The same for batches from before this page was opened: when it first looked into them */
  firstSeen: Map<string, Moment>;
}

type ClockContext = Pick<EngineContext, 'ledger'>;

const pageClocks = new WeakMap<Ledger, PageClock>();

function getPageClock({ ledger }: ClockContext): PageClock {
  const existing = pageClocks.get(ledger);
  if (existing) {
    return existing;
  }
  const created: PageClock = { sent: new Map(), firstSeen: new Map() };
  pageClocks.set(ledger, created);
  return created;
}

/** A date as Salesforce sent it */
export function parseServerDate(date: unknown): ServerMs | undefined {
  const milliseconds = typeof date === 'string' ? Date.parse(date) : NaN;
  return Number.isNaN(milliseconds) ? undefined : (milliseconds as ServerMs);
}

export const addMs = (serverMs: ServerMs, milliseconds: number) => (serverMs + milliseconds) as ServerMs;

export const toServerIso = (serverMs: ServerMs) => new Date(serverMs).toISOString();

const isSameOrigin = (origin: number, known: KnownClock) => Math.abs(origin - known.origin) <= MAX_DRIFT_MS;

/** When this moment was in the org, or undefined when that is not known */
export function toServerMs(context: ClockContext, { monotonicMs, origin, serverMs }: Moment): ServerMs | undefined {
  const { known } = getPageClock(context);
  return serverMs ?? (known && isSameOrigin(origin, known) ? ((monotonicMs + known.offsetMs) as ServerMs) : undefined);
}

export function now(context: ClockContext): Moment {
  const monotonicMs = performance.now();
  const moment: Moment = { monotonicMs, origin: Date.now() - monotonicMs };
  return { ...moment, serverMs: toServerMs(context, moment) };
}

/** How long ago this was. Never too long: a page that is asleep can miss time, which makes it wait longer. */
export const getElapsedMs = ({ monotonicMs }: Pick<Moment, 'monotonicMs'>) => Math.max(0, performance.now() - monotonicMs);

export const isClockKnown = (context: ClockContext) => now(context).serverMs !== undefined;

function setKnownClock(context: ClockContext, serverMs: ServerMs, from: Moment, to: Moment) {
  // It was that time somewhere in between, so the middle is off by half of it at most
  if (to.monotonicMs - from.monotonicMs <= 2 * CLOCK_TOLERANCE_MS && Math.abs(to.origin - from.origin) <= MAX_DRIFT_MS) {
    getPageClock(context).known = { offsetMs: serverMs - (from.monotonicMs + to.monotonicMs) / 2, origin: to.origin, measured: to };
  }
}

/**
 * Asks the org what time it is, unless that was measured lately. Has to come before anything whose time matters later.
 * Every load and undo starts with `isStart`, which always asks.
 */
export async function syncClock(
  context: Pick<EngineContext, 'ledger' | 'target' | 'logger'>,
  { isStart = false }: { isStart?: boolean } = {},
): Promise<void> {
  const { target, logger } = context;
  const clock = getPageClock(context);
  const isAskedLately = clock.askedAt !== undefined && getElapsedMs({ monotonicMs: clock.askedAt }) < ASK_AGAIN_MS;
  const isKnown = isClockKnown(context);
  const isRecent = isKnown && !!clock.known && getElapsedMs(clock.known.measured) < MEASUREMENT_VALID_MS;
  // Once the clock of the device moved, what was known is wrong and the last answer says nothing about the next one
  const hasMoved = !!clock.known && !isKnown;
  if (!target.serverTime || (!isStart && (isRecent || (isAskedLately && !hasMoved)))) {
    return;
  }
  const from = now(context);
  if (hasMoved) {
    clock.known = undefined;
  }
  clock.askedAt = from.monotonicMs;
  try {
    const serverMs = await target.serverTime();
    if (serverMs !== undefined) {
      setKnownClock(context, serverMs, from, now(context));
    }
  } catch (ex) {
    logger.info('The target org did not say what time it is', { message: ex instanceof Error ? ex.message : String(ex) });
  }
}

/** For a client that cannot ask: a record that was created between these two moments says what time it was */
export const learnClock = (context: ClockContext, createdAt: ServerMs, sent: Moment, answered: Moment) =>
  setKnownClock(context, createdAt, sent, answered);

/** The result is stored with the batch */
export function markSent(context: ClockContext, batchId: string): Pick<LedgerBatch, 'sentAt' | 'sentAtServerMs'> {
  const moment = now(context);
  getPageClock(context).sent.set(batchId, moment);
  return { sentAt: Date.now(), ...(moment.serverMs === undefined ? {} : { sentAtServerMs: moment.serverMs }) };
}

/**
 * Has to be called right before the request, when the batch is stored. Storing it can take long, or the device can have
 * been asleep since: the wait for a lost request counts from here.
 */
export async function markRequestStart(
  context: Pick<EngineContext, 'ledger' | 'target' | 'logger'>,
  stored: LedgerBatch,
): Promise<LedgerBatch> {
  let batch = stored;
  for (;;) {
    const before = getSentMoment(context, batch);
    const patch = markSent(context, batch.id);
    const start = getSentMoment(context, batch);
    const isLate =
      !!before &&
      !!start &&
      (start.monotonicMs - before.monotonicMs > MAX_DRIFT_MS || Math.abs(start.origin - before.origin) > MAX_DRIFT_MS);
    if (!isLate) {
      return batch;
    }
    await syncClock(context);
    batch = { ...batch, sentAtServerMs: undefined, ...patch, ...markSent(context, batch.id) };
    await context.ledger.putBatch(batch);
  }
}

export const getSentMoment = (context: ClockContext, { id }: LedgerBatch): Moment | undefined => getPageClock(context).sent.get(id);

/** Undefined for a batch from before this page was opened that was sent without knowing the time in the org */
export function getSentAtServerMs(context: ClockContext, { id, sentAtServerMs }: LedgerBatch): ServerMs | undefined {
  const moment = getPageClock(context).sent.get(id);
  return sentAtServerMs ?? (moment && toServerMs(context, moment));
}

/**
 * For how long a request has certainly been under way, to wait until it cannot be running any more. When that cannot be
 * told, the wait starts when it is first looked into.
 */
export function getMsSinceSent(context: ClockContext, batch: LedgerBatch): number {
  const { sent, firstSeen } = getPageClock(context);
  const current = now(context);
  const moment = sent.get(batch.id) ?? firstSeen.get(batch.id) ?? current;
  if (moment === current) {
    firstSeen.set(batch.id, current);
  }
  const sentAtServerMs = getSentAtServerMs(context, batch);
  const onServerMs =
    current.serverMs !== undefined && sentAtServerMs !== undefined ? current.serverMs - sentAtServerMs - 2 * CLOCK_TOLERANCE_MS : 0;
  return Math.max(getElapsedMs(moment), onServerMs);
}

/**
 * What is stored when it is settled. Something that wrote nothing was over when it was sent. One that may still be
 * running gets no end, so that what it changes later is not taken for an edit.
 */
export function getSettledPatch(
  context: ClockContext,
  batch: LedgerBatch,
  {
    settled = now(context),
    wroteNothing = false,
    mayStillRun = false,
  }: { settled?: Moment; wroteNothing?: boolean; mayStillRun?: boolean } = {},
): Pick<LedgerBatch, 'state' | 'settledAt' | 'sentAtServerMs' | 'settledAtServerMs' | 'completedAtServerMs'> {
  const sentAtServerMs = getSentAtServerMs(context, batch);
  return {
    state: 'settled',
    settledAt: batch.settledAt ?? Date.now(),
    sentAtServerMs,
    settledAtServerMs: mayStillRun ? undefined : toServerMs(context, settled),
    completedAtServerMs: wroteNothing ? sentAtServerMs : batch.completedAtServerMs,
  };
}
