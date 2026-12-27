import { AdminSessionUser, TeamMemberToAdd } from '@jetstream/admin/types';
import { prisma } from '@jetstream/api-config';
import { AuditLogAction, AuditLogResource, createAuditLog } from '@jetstream/audit-logs';
import { revokeAllUserSessions } from '@jetstream/auth/server';
import { escapeLikePattern, TransactionClient } from '@jetstream/prisma';
import { assertSeatAvailable, findDefaultAccessProfileId, isBillableRole, withTeamLock } from '@jetstream/team-seats';
import { TEAM_MEMBER_STATUS_ACTIVE, TeamMemberRole } from '@jetstream/types';
import { ConflictError, NotFoundError, RequestMetadata } from '../utils/route.utils';

export interface AddedTeamMember {
  userId: string;
  email: string;
  role: TeamMemberRole;
}

/**
 * Adds an existing user straight to a team, with no invitation or email. Applies the same rules as
 * accepting an invitation: one team per user and a free seat for billable roles. An invitation the
 * team has open for the user's email is removed first, so it stops reserving a seat.
 *
 * The user's sessions are revoked rather than patched with the new membership: they were signed in under
 * no team's login rules, and signing in again is what applies the team's MFA and SSO requirements (a new
 * team requires MFA by default). Revoking in the same transaction means a membership never commits while
 * those sessions are still live.
 *
 * The caller's transaction must hold the team's seat lock, or have created the team itself.
 */
export async function addMemberInTransaction(
  tx: TransactionClient,
  teamId: string,
  { userId, role }: TeamMemberToAdd,
): Promise<AddedTeamMember> {
  const user = await tx.orm.public.User.where({ id: userId })
    .select('email')
    .include('teamMembership', (membership) => membership.select('teamId'))
    .first();
  if (!user) {
    throw new NotFoundError(`User ${userId} not found`);
  }
  if (user.teamMembership) {
    throw new ConflictError(`${user.email} already belongs to a team. A user can belong to only one team.`);
  }

  await tx.orm.public.TeamMemberInvitation.where({ teamId })
    .where((invitation) => invitation.email.ilike(escapeLikePattern(user.email)))
    .deleteAndCount();
  if (isBillableRole(role)) {
    await assertSeatAvailable(tx, { teamId, kind: 'ADD', role });
  }
  // TeamMember.userId is unique, so a user who joins another team concurrently fails here with a 409
  // Same default profile as domain auto-join and SSO JIT
  const accessProfileId = await findDefaultAccessProfileId(tx, teamId);
  await tx.orm.public.TeamMember.select('teamId').create({ teamId, userId, role, status: TEAM_MEMBER_STATUS_ACTIVE, accessProfileId });
  // No notifySessionsRevoked after commit: its listener lives in the main API's socket server, not this process.
  // Those sockets are push-only and their sessions are gone, so they lose access on the next request or reconnect.
  await revokeAllUserSessions(userId, null, tx);

  return { userId, email: user.email, role };
}

/** Run after the membership commits */
export async function recordMembersAdded(
  teamId: string,
  members: AddedTeamMember[],
  admin: AdminSessionUser,
  requestMetadata: RequestMetadata,
) {
  for (const { userId, email, role } of members) {
    await createAuditLog({
      action: AuditLogAction.ADMIN_TEAM_MEMBER_ADDED,
      resource: AuditLogResource.TEAM,
      resourceId: teamId,
      metadata: { adminEmail: admin.email, userId, email, role },
      ...requestMetadata,
    });
  }
}

export async function addTeamMember(
  teamId: string,
  member: TeamMemberToAdd,
  admin: AdminSessionUser,
  requestMetadata: RequestMetadata,
): Promise<AddedTeamMember> {
  const team = await prisma.orm.public.Team.where({ id: teamId }).select('id').first();
  if (!team) {
    throw new NotFoundError(`Team ${teamId} not found`);
  }

  const addedMember = await withTeamLock(teamId, (tx) => addMemberInTransaction(tx, teamId, member));
  await recordMembersAdded(teamId, [addedMember], admin, requestMetadata);
  return addedMember;
}
