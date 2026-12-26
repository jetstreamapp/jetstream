import { AdminSessionUser, TeamDomainItem } from '@jetstream/admin/types';
import { AuditLogAction, AuditLogResource, createAuditLog } from '@jetstream/audit-logs';
import { lockTeamLoginConfiguration } from '@jetstream/auth/server';
import { requireRow } from '@jetstream/prisma';
import { BLOCKED_PUBLIC_EMAIL_DOMAINS } from '@jetstream/shared/constants';
import { withTeamLock } from '@jetstream/team-seats';
import { randomBytes } from 'node:crypto';
import { AdminHttpError, ConflictError, NotFoundError, RequestMetadata } from '../utils/route.utils';

const DOMAIN_STATUS_VERIFIED = 'VERIFIED';
/** `verificationCode` is deliberately left out */
const DOMAIN_FIELDS = ['id', 'domain', 'status', 'verifiedAt', 'createdAt'] as const;
/** Same format the main API writes, so a record created here looks like any other */
const VERIFICATION_CODE_PREFIX = 'jetstream-verification=';

/**
 * Marks a domain as verified for a team without the DNS check, the same end state the main API reaches when
 * a team admin verifies through DNS. Approves a pending record the team already added, or creates one.
 * The team's login configuration lists its verified domains, which SSO and domain auto-join rely on.
 */
export async function approveTeamDomain(
  teamId: string,
  domain: string,
  admin: AdminSessionUser,
  requestMetadata: RequestMetadata,
): Promise<TeamDomainItem> {
  if (BLOCKED_PUBLIC_EMAIL_DOMAINS.has(domain)) {
    throw new AdminHttpError(400, `${domain} is a public email provider and cannot belong to a team`);
  }

  // Team row first, then the login configuration: the same order the main API takes them in. The domain
  // insert below also needs a key-share lock on the team row, so taking them in the other order deadlocks
  // against a team admin's concurrent SSO or domain change.
  const { verification, previousStatus } = await withTeamLock(teamId, async (tx) => {
    const team = await tx.orm.public.Team.where({ id: teamId }).select('id').first();
    if (!team) {
      throw new NotFoundError(`Team ${teamId} not found`);
    }
    await lockTeamLoginConfiguration(tx, teamId);

    // DomainVerification.domain is unique across all teams
    const existing = await tx.orm.public.DomainVerification.where({ domain })
      .select('id', 'teamId', 'status')
      .include('team', (owningTeam) => owningTeam.select('name'))
      .first();
    if (existing && existing.teamId !== teamId) {
      throw new ConflictError(`${domain} is already claimed by the team "${existing.team?.name}" (${existing.teamId})`);
    }

    const verifiedAt = new Date();
    const verification = existing
      ? requireRow(
          await tx.orm.public.DomainVerification.where({ id: existing.id })
            .select(...DOMAIN_FIELDS)
            .updateFirst({ status: DOMAIN_STATUS_VERIFIED, verifiedAt }),
          'DomainVerification',
        )
      : await tx.orm.public.DomainVerification.select(...DOMAIN_FIELDS).create({
          teamId,
          domain,
          status: DOMAIN_STATUS_VERIFIED,
          verifiedAt,
          verificationCode: `${VERIFICATION_CODE_PREFIX}${randomBytes(16).toString('hex')}`,
        });

    const verifiedDomains = await tx.orm.public.DomainVerification.where({ teamId, status: DOMAIN_STATUS_VERIFIED }).select('domain').all();
    requireRow(
      await tx.orm.public.LoginConfiguration.where({ teamId })
        .select('id')
        .updateFirst({ domains: verifiedDomains.map(({ domain }) => domain) }),
      'LoginConfiguration',
    );

    return { verification, previousStatus: existing?.status ?? null };
  });

  await createAuditLog({
    action: AuditLogAction.ADMIN_TEAM_DOMAIN_APPROVED,
    resource: AuditLogResource.TEAM,
    resourceId: teamId,
    metadata: { adminEmail: admin.email, domain, domainVerificationId: verification.id, previousStatus },
    ...requestMetadata,
  });

  return {
    id: verification.id,
    domain: verification.domain,
    status: verification.status,
    verifiedAt: verification.verifiedAt?.toISOString() ?? null,
    createdAt: verification.createdAt.toISOString(),
  };
}
