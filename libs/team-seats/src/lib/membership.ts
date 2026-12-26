import { requireRow, TransactionClient } from '@jetstream/prisma';
import { TEAM_MEMBER_STATUS_ACTIVE } from '@jetstream/types';
import { assertSeatAvailable, lockTeamRow } from './seat-enforcement';
import { isBillableRole } from './seat-math';

export interface AcceptedInvitation {
  id: string;
  role: string;
}

/** Called under the team lock with the invitation as it is now. Throw to refuse the acceptance before any seat is taken. */
export type AssertInvitationAcceptable = (tx: TransactionClient, current: { role: string }) => Promise<void> | void;

/**
 * Converts an invitation into an active membership. This is the single implementation for accepting
 * from the dashboard, accepting during signup or login, and SSO just-in-time provisioning, so the seat
 * check cannot be skipped by one of the paths.
 *
 * Callers pass the transaction client; the team row lock is re-taken here so the function is safe
 * whether or not the caller already holds it.
 *
 * Eligibility decided before the lock (for example the SSO requirement for the invited role) is stale once
 * the role is re-read, so a caller that made such a decision passes `assertAcceptable` to repeat it against
 * the role that is about to be granted.
 */
export async function addMemberFromInvitation(
  tx: TransactionClient,
  {
    teamId,
    userId,
    invitation,
    assertAcceptable,
  }: { teamId: string; userId: string; invitation: AcceptedInvitation; assertAcceptable?: AssertInvitationAcceptable },
): Promise<{ role: string; status: string; accessProfileId: string | null }> {
  await lockTeamRow(tx, teamId);
  // The caller read the invitation before taking the lock. Re-read it here, expiry included, so one
  // revoked, re-roled or expired in the meantime cannot still grant its privileges or its seat: an
  // expired invitation stops reserving a seat, so accepting it would push the team past its cap.
  const { role, accessProfileId } = await tx.orm.public.TeamMemberInvitation.where({ id: invitation.id, teamId })
    .where((currentInvitation) => currentInvitation.expiresAt.gte(new Date()))
    .select('role', 'accessProfileId')
    .firstOrThrow();
  await assertAcceptable?.(tx, { role });
  if (isBillableRole(role)) {
    await assertSeatAvailable(tx, { teamId, kind: 'ACCEPT_INVITATION', role });
  }
  requireRow(await tx.orm.public.TeamMemberInvitation.where({ id: invitation.id }).deleteFirst());
  // Role and access profile come from the locked re-read, so callers that report what was accepted
  // (the audit log) describe the membership that was actually created rather than their stale snapshot.
  return tx.orm.public.TeamMember.select('role', 'status', 'accessProfileId').create({
    teamId,
    userId,
    role,
    status: TEAM_MEMBER_STATUS_ACTIVE,
    accessProfileId,
    createdById: userId,
    updatedById: userId,
  });
}

/**
 * The access profile applied to members who join without an invitation (domain auto-join and SSO JIT
 * provisioning) and to invitations created without an explicit profile. NULL means full access.
 */
export async function findDefaultAccessProfileId(tx: TransactionClient, teamId: string): Promise<string | null> {
  const defaultProfile = await tx.orm.public.TeamAccessProfile.where({ teamId, isDefault: true })
    .orderBy((accessProfile) => accessProfile.createdAt.asc())
    .select('id')
    .first();
  return defaultProfile?.id ?? null;
}
