import { prisma } from '@jetstream/api-config';
import { DbExecutor, TransactionClient } from '@jetstream/prisma';
import {
  BILLABLE_ROLES,
  TEAM_BILLING_STATUS_PAST_DUE,
  TEAM_MEMBER_STATUS_ACTIVE,
  TeamSeatCheckKind,
  TeamSeatLimitErrorCode,
  TeamSeatSummary,
} from '@jetstream/types';
import { evaluateSeatCheck, summarizeSeats } from './seat-math';

export type SeatDbClient = DbExecutor;

const BILLABLE_ROLE_LIST = Array.from(BILLABLE_ROLES);

const SEAT_LIMIT_MESSAGES: Record<TeamSeatLimitErrorCode, string> = {
  NO_SEATS: 'Your team has no available seats. Purchase more seats, deactivate a user, or cancel a pending invitation.',
  PAST_DUE: 'Your account is past-due. New users cannot be added until billing is resolved.',
};

/** What the API sends back with a seat rejection so the client can explain it and offer the right fix. */
export interface SeatLimitErrorData {
  code: TeamSeatLimitErrorCode;
  kind: TeamSeatCheckKind;
  role: string | null;
  seats: TeamSeatSummary | null;
}

/**
 * Thrown when a membership change needs a seat the team does not have. `status` and `additionalData`
 * are read duck-typed by the API error handler, the same way it reads `status` off any error, so the
 * handler needs no import from this library.
 */
export class SeatLimitError extends Error {
  readonly status = 400;
  readonly code: TeamSeatLimitErrorCode;
  readonly teamId: string;
  readonly kind: TeamSeatCheckKind;
  /** The role the caller was trying to grant, when it was known at the check */
  readonly role: string | null;
  readonly seats: TeamSeatSummary | null;
  readonly additionalData: SeatLimitErrorData;

  constructor({
    code,
    teamId,
    kind,
    seats,
    role = null,
  }: {
    code: TeamSeatLimitErrorCode;
    teamId: string;
    kind: TeamSeatCheckKind;
    seats: TeamSeatSummary | null;
    role?: string | null;
  }) {
    super(SEAT_LIMIT_MESSAGES[code]);
    this.name = 'SeatLimitError';
    this.code = code;
    this.teamId = teamId;
    this.kind = kind;
    this.role = role;
    this.seats = seats;
    // Someone accepting an invitation is not a member yet, so the team's seat counts stay out of the response
    this.additionalData = { code, kind, role, seats: kind === 'ACCEPT_INVITATION' ? null : seats };
  }
}

/**
 * Serializes every membership, seat and team-admin write for a team on its row lock. Taking the lock before
 * counting means two concurrent invites cannot both see the last free seat, and a permission re-read under it
 * cannot be invalidated by a concurrent membership change. Never hold it across a network call.
 */
export async function lockTeamRow(tx: TransactionClient, teamId: string): Promise<void> {
  await tx.query(tx.raw.sql`SELECT "id" FROM "team" WHERE "id" = ${teamId}::uuid FOR UPDATE`.returnsRow({ id: 'pg/uuid@1' }).build());
}

/**
 * Runs at the database's default ReadCommitted isolation on purpose: each statement takes a fresh snapshot, so
 * counts taken after the lock is acquired see every committed write. Under Serializable the snapshot would be
 * fixed before the lock wait and correctness would rest on serialization failures plus a retry loop.
 */
export async function withTeamLock<T>(teamId: string, fn: (tx: TransactionClient) => Promise<T>): Promise<T> {
  return prisma.transaction(async (tx) => {
    // Bounded so waiters cannot pile up, each holding a connection, behind a stalled request
    await tx.execute(tx.raw.sql`SET LOCAL lock_timeout = '15s'`.affectedCount().build());
    await lockTeamRow(tx, teamId);
    return fn(tx);
  });
}

export interface TeamSeatContext {
  billingStatus: string;
  seats: TeamSeatSummary;
}

/** Counts seat usage straight from the database. */
export async function getTeamSeatSummary(
  db: SeatDbClient,
  { teamId, now = new Date() }: { teamId: string; now?: Date },
): Promise<TeamSeatContext> {
  const team = await db.orm.public.Team.where({ id: teamId })
    .select('billingStatus')
    .include('billingAccount', (billingAccount) =>
      billingAccount.select('licenseCountLimit', 'pendingSeatQuantity', 'pendingSeatEffectiveAt', 'includedSeats'),
    )
    .firstOrThrow();
  const { total: usedSeats } = await db.orm.public.TeamMember.where({ teamId, status: TEAM_MEMBER_STATUS_ACTIVE })
    .where((member) => member.role.in(BILLABLE_ROLE_LIST))
    .aggregate((aggregate) => ({ total: aggregate.count() }));
  const { total: reservedSeats } = await db.orm.public.TeamMemberInvitation.where({ teamId })
    .where((invitation) => invitation.role.in(BILLABLE_ROLE_LIST))
    .where((invitation) => invitation.expiresAt.gte(now))
    .aggregate((aggregate) => ({ total: aggregate.count() }));

  return {
    billingStatus: team.billingStatus,
    seats: summarizeSeats({
      // A null limit reads as uncapped on purpose. It is the state of every team until the seat
      // backfill runs, and of a brand-new team between checkout and its first Stripe sync. Failing
      // closed here would lock a paying team out of adding anyone over a sync hiccup.
      purchasedSeats: team.billingAccount?.licenseCountLimit ?? null,
      pendingSeats: team.billingAccount?.pendingSeatQuantity ?? null,
      pendingEffectiveAt: team.billingAccount?.pendingSeatEffectiveAt ?? null,
      usedSeats,
      reservedSeats,
      includedSeats: team.billingAccount?.includedSeats ?? null,
    }),
  };
}

export interface SeatCheckParams {
  teamId: string;
  kind: TeamSeatCheckKind;
  /** The role being granted; carried on the error so the seat-block audit entry records what was attempted */
  role?: string;
}

/** Throws SeatLimitError when the team is past due or the requested kind of addition has no seat. */
export async function assertSeatAvailable(db: SeatDbClient, { teamId, kind, role }: SeatCheckParams): Promise<TeamSeatSummary> {
  const { billingStatus, seats } = await getTeamSeatSummary(db, { teamId });
  if (billingStatus === TEAM_BILLING_STATUS_PAST_DUE) {
    throw new SeatLimitError({ code: 'PAST_DUE', teamId, kind, seats, role });
  }
  const result = evaluateSeatCheck(seats, kind);
  if (!result.ok) {
    throw new SeatLimitError({ code: result.code, teamId, kind, seats, role });
  }
  return seats;
}

/** Non-throwing variant for flows that degrade gracefully, such as domain auto-join at signup. */
export async function checkSeatAvailability(
  db: SeatDbClient,
  params: SeatCheckParams,
): Promise<{ ok: true; seats: TeamSeatSummary } | { ok: false; error: SeatLimitError }> {
  try {
    return { ok: true, seats: await assertSeatAvailable(db, params) };
  } catch (ex) {
    if (ex instanceof SeatLimitError) {
      return { ok: false, error: ex };
    }
    throw ex;
  }
}
