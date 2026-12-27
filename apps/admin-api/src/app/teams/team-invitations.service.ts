import { AdminSessionUser, SendTeamInvitationRequest, TeamInvitationItem } from '@jetstream/admin/types';
import { prisma } from '@jetstream/api-config';
import { AuditLogAction, AuditLogResource, createAuditLog } from '@jetstream/audit-logs';
import { sendTeamInviteEmail } from '@jetstream/email';
import { escapeLikePattern, requireRow, TransactionClient } from '@jetstream/prisma';
import { assertSeatAvailable, findDefaultAccessProfileId, isBillableRole, withTeamLock } from '@jetstream/team-seats';
import { addDays } from 'date-fns';
import { ConflictError, NotFoundError, RequestMetadata } from '../utils/route.utils';

/** Must match TEAM_INVITE_EXPIRES_DAYS in the main API so emails and expiry agree */
const TEAM_INVITE_EXPIRES_DAYS = 14;

const INVITATION_FIELDS = ['id', 'email', 'role', 'token', 'expiresAt', 'lastSentAt', 'createdAt'] as const;

function toInvitationItem({
  id,
  email,
  role,
  expiresAt,
  lastSentAt,
  createdAt,
}: {
  id: string;
  email: string;
  role: string;
  expiresAt: Date;
  lastSentAt: Date;
  createdAt: Date;
}): TeamInvitationItem {
  return {
    id,
    email,
    role,
    expiresAt: expiresAt.toISOString(),
    lastSentAt: lastSentAt.toISOString(),
    createdAt: createdAt.toISOString(),
  };
}

/** Whether any user with this email, ignoring case, already belongs to a team */
async function hasTeamMembership(tx: TransactionClient, email: string): Promise<boolean> {
  const { total } = await tx.orm.public.TeamMember.where((member) =>
    member.user.some((user) => user.email.ilike(escapeLikePattern(email))),
  ).aggregate((aggregate) => ({ total: aggregate.count() }));
  return total > 0;
}

async function findTeamOrThrow(teamId: string) {
  const team = await prisma.orm.public.Team.where({ id: teamId }).select('id', 'name').first();
  if (!team) {
    throw new NotFoundError(`Team ${teamId} not found`);
  }
  return team;
}

/** The invitation is already saved, so a delivery failure (logged by sendTeamInviteEmail) is recorded in the audit entry */
async function sendInvitationEmail(
  team: { id: string; name: string },
  invitation: { email: string; token: string },
): Promise<{ emailFailed: boolean }> {
  try {
    await sendTeamInviteEmail({
      emailAddress: invitation.email,
      teamId: team.id,
      teamName: team.name,
      token: invitation.token,
      expiresInDays: TEAM_INVITE_EXPIRES_DAYS,
    });
    return { emailFailed: false };
  } catch {
    return { emailFailed: true };
  }
}

/**
 * Creates an invitation and emails it. Only ever called from an explicit admin action, never as a
 * side effect of provisioning. Applies the same rules as the main API's createTeamInvitation:
 * one team per user, one open invitation per email, and a free seat for billable roles.
 */
export async function sendTeamInvitation(
  teamId: string,
  { email, role }: SendTeamInvitationRequest,
  admin: AdminSessionUser,
  requestMetadata: RequestMetadata,
): Promise<TeamInvitationItem> {
  const team = await findTeamOrThrow(teamId);

  const invitation = await withTeamLock(teamId, async (tx) => {
    if (await hasTeamMembership(tx, email)) {
      throw new ConflictError(`${email} is already a member of a team. A user can belong to only one team.`);
    }

    const { total: openInvitationCount } = await tx.orm.public.TeamMemberInvitation.where({ teamId, email })
      .where((invitation) => invitation.expiresAt.gte(new Date()))
      .aggregate((aggregate) => ({ total: aggregate.count() }));
    if (openInvitationCount > 0) {
      throw new ConflictError(`An invitation for ${email} is already open. Resend or revoke it instead.`);
    }

    // An expired invitation for the same email would block the unique (teamId, email) constraint
    await tx.orm.public.TeamMemberInvitation.where({ teamId, email }).deleteAndCount();

    if (isBillableRole(role)) {
      await assertSeatAvailable(tx, { teamId, kind: 'ADD', role });
    }

    const now = new Date();
    // Same as invitations sent from the Team Dashboard without an explicit profile
    const accessProfileId = await findDefaultAccessProfileId(tx, teamId);
    return tx.orm.public.TeamMemberInvitation.select(...INVITATION_FIELDS).create({
      teamId,
      email,
      role,
      accessProfileId,
      expiresAt: addDays(now, TEAM_INVITE_EXPIRES_DAYS),
      lastSentAt: now,
    });
  });

  const { emailFailed } = await sendInvitationEmail(team, invitation);

  await createAuditLog({
    action: AuditLogAction.ADMIN_TEAM_INVITATION_SENT,
    resource: AuditLogResource.TEAM,
    resourceId: teamId,
    metadata: { adminEmail: admin.email, invitationId: invitation.id, email, role, ...(emailFailed && { emailFailed }) },
    ...requestMetadata,
  });

  return toInvitationItem(invitation);
}

export async function resendTeamInvitation(
  teamId: string,
  invitationId: string,
  admin: AdminSessionUser,
  requestMetadata: RequestMetadata,
): Promise<TeamInvitationItem> {
  const team = await findTeamOrThrow(teamId);

  const invitation = await withTeamLock(teamId, async (tx) => {
    const existingInvitation = await tx.orm.public.TeamMemberInvitation.where({ id: invitationId, teamId })
      .select(...INVITATION_FIELDS)
      .first();
    if (!existingInvitation) {
      throw new NotFoundError(`Invitation ${invitationId} not found`);
    }

    if (await hasTeamMembership(tx, existingInvitation.email)) {
      throw new ConflictError(`${existingInvitation.email} has joined a team since this was sent. Revoke the invitation instead.`);
    }

    // An open billable invitation already holds its seat; an expired one has to take a seat again
    const now = new Date();
    if (isBillableRole(existingInvitation.role) && existingInvitation.expiresAt < now) {
      await assertSeatAvailable(tx, { teamId, kind: 'ADD', role: existingInvitation.role });
    }

    return requireRow(
      await tx.orm.public.TeamMemberInvitation.where({ id: invitationId })
        .select(...INVITATION_FIELDS)
        .updateFirst({ expiresAt: addDays(now, TEAM_INVITE_EXPIRES_DAYS), lastSentAt: now }),
      'TeamMemberInvitation',
    );
  });

  const { emailFailed } = await sendInvitationEmail(team, invitation);

  await createAuditLog({
    action: AuditLogAction.ADMIN_TEAM_INVITATION_RESENT,
    resource: AuditLogResource.TEAM,
    resourceId: teamId,
    metadata: {
      adminEmail: admin.email,
      invitationId,
      email: invitation.email,
      role: invitation.role,
      ...(emailFailed && { emailFailed }),
    },
    ...requestMetadata,
  });

  return toInvitationItem(invitation);
}

export async function revokeTeamInvitation(
  teamId: string,
  invitationId: string,
  admin: AdminSessionUser,
  requestMetadata: RequestMetadata,
): Promise<{ id: string }> {
  const invitation = await prisma.orm.public.TeamMemberInvitation.where({ id: invitationId, teamId }).select('email', 'role').first();
  if (!invitation) {
    throw new NotFoundError(`Invitation ${invitationId} not found`);
  }

  requireRow(await prisma.orm.public.TeamMemberInvitation.where({ id: invitationId }).select('id').deleteFirst(), 'TeamMemberInvitation');

  await createAuditLog({
    action: AuditLogAction.ADMIN_TEAM_INVITATION_REVOKED,
    resource: AuditLogResource.TEAM,
    resourceId: teamId,
    metadata: { adminEmail: admin.email, invitationId, email: invitation.email, role: invitation.role },
    ...requestMetadata,
  });

  return { id: invitationId };
}
