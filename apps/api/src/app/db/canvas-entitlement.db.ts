import { prisma } from '@jetstream/api-config';
import { escapeLikePattern, isUniqueConstraintError, type Contract } from '@jetstream/prisma';
import {
  SALESFORCE_CANVAS_ORG_LIMIT,
  SalesforceCanvasOrg,
  SalesforceCanvasOrgSchema,
  SalesforceCanvasOrgStatus,
  SalesforceCanvasOrgStatusSchema,
} from '@jetstream/types';
import { or, type ShorthandWhereFilter } from '@prisma/orm-postgres/orm-client';
import { NotFoundError, UserFacingError } from '../utils/error-handler';

/**
 * Resolves the authorized-org cap for a scope. Kept as a function so it can vary per plan later
 * without touching the callers. Enforced by `createCanvasOrg`; the access gate never checks it, so
 * manually-inserted DB rows intentionally still bypass the cap for one-off edge cases.
 */
export function getCanvasOrgLimit(): number {
  return SALESFORCE_CANVAS_ORG_LIMIT;
}

/**
 * Parses the "My Domain" base from a Salesforce instance URL so an entitled production org can
 * extend access to its sandboxes (which share the My Domain base but get a brand-new org id).
 *
 *   prod:    https://acme.my.salesforce.com               -> "acme"
 *   sandbox: https://acme--uat.sandbox.my.salesforce.com  -> "acme"
 *
 * This is a usability convenience, not a security boundary (admins can rename My Domain).
 */
export function parseMyDomainBase(instanceUrl: string): string | null {
  try {
    const { hostname } = new URL(instanceUrl);
    const [subdomain] = hostname.split('.');
    // Strip any sandbox suffix ("acme--uat" -> "acme")
    return subdomain?.split('--')[0] || null;
  } catch {
    return null;
  }
}

/**
 * Confirms the owning scope of an authorized-org record still holds the `salesforceCanvas`
 * entitlement, so a cancelled subscription immediately revokes all of that owner's orgs.
 */
async function ownerHasCanvasEntitlement(owner: { jetstreamUserId: string | null; teamId: string | null }): Promise<boolean> {
  if (owner.teamId) {
    const { total } = await prisma.orm.public.TeamEntitlement.where({ teamId: owner.teamId, salesforceCanvas: true })
      .where((teamEntitlement) => teamEntitlement.team.some({ status: 'ACTIVE' }))
      .aggregate((aggregate) => ({ total: aggregate.count() }));
    return total > 0;
  }
  if (owner.jetstreamUserId) {
    const { total } = await prisma.orm.public.Entitlement.where({ userId: owner.jetstreamUserId, salesforceCanvas: true }).aggregate(
      (aggregate) => ({ total: aggregate.count() }),
    );
    return total > 0;
  }
  return false;
}

/**
 * Determines whether a Salesforce org may use the Jetstream Canvas app.
 *
 * Access requires BOTH:
 *  1. an ACTIVE `SalesforceCanvasOrg` authorization record (matched by org id, or by My Domain base
 *     so an entitled production org also covers its sandboxes), AND
 *  2. the owning user/team still holding the `salesforceCanvas` entitlement.
 *
 * Authorization records are created manually for MVP
 */
export async function isCanvasOrgEntitled(organizationId: string, instanceUrl?: string | null): Promise<boolean> {
  const orgIdPrefix = organizationId.slice(0, 15);
  const myDomainBase = instanceUrl ? parseMyDomainBase(instanceUrl) : null;

  const authorizedOrgs = await prisma.orm.public.SalesforceCanvasOrg.where({ status: 'ACTIVE' })
    .where((canvasOrg) =>
      or(
        canvasOrg.organizationId.like(`${escapeLikePattern(orgIdPrefix)}%`),
        ...(myDomainBase ? [canvasOrg.myDomainBase.eq(myDomainBase)] : []),
      ),
    )
    .select('jetstreamUserId', 'teamId')
    .all();

  for (const owner of authorizedOrgs) {
    if (await ownerHasCanvasEntitlement(owner)) {
      return true;
    }
  }
  return false;
}

/**
 * Identifies which scope owns a set of authorized Canvas orgs. Ownership is a strict user XOR team
 * (enforced by the `salesforce_canvas_org_owner_check` DB constraint), so every query is scoped to
 * exactly one of these for tenant isolation.
 */
export type CanvasOrgOwnerScope = { type: 'user'; userId: string } | { type: 'team'; teamId: string };

function ownerWhere(owner: CanvasOrgOwnerScope): ShorthandWhereFilter<Contract, 'public', 'SalesforceCanvasOrg'> {
  return owner.type === 'team' ? { teamId: owner.teamId } : { jetstreamUserId: owner.userId };
}

const CANVAS_ORG_FIELDS = [
  'id',
  'organizationId',
  'instanceUrl',
  'myDomainBase',
  'orgName',
  'isSandbox',
  'status',
  'createdAt',
  'updatedAt',
] as const;

export async function listCanvasOrgsForOwner(owner: CanvasOrgOwnerScope): Promise<SalesforceCanvasOrg[]> {
  const canvasOrgs = await prisma.orm.public.SalesforceCanvasOrg.where(ownerWhere(owner))
    .select(...CANVAS_ORG_FIELDS)
    .orderBy((canvasOrg) => canvasOrg.createdAt.asc())
    .all();
  return SalesforceCanvasOrgSchema.array().parse(canvasOrgs);
}

export async function createCanvasOrg({
  owner,
  authorizedByUserId,
  organizationId,
  myDomainBase,
  orgName,
}: {
  owner: CanvasOrgOwnerScope;
  authorizedByUserId: string;
  organizationId: string;
  myDomainBase: string;
  orgName?: string | null;
}): Promise<SalesforceCanvasOrg> {
  // Normalize to the 15-char id prefix so the 15/18-char forms of the same org collapse to a single
  // row (via the unique constraint) and match the access gate's `startsWith` lookup in isCanvasOrgEntitled.
  const normalizedOrgId = organizationId.trim().slice(0, 15);
  const normalizedDomain = myDomainBase.trim().toLowerCase();

  const ownerLockPrefix = owner.type === 'team' ? 'canvas-org:team:' : 'canvas-org:user:';
  const ownerId = owner.type === 'team' ? owner.teamId : owner.userId;

  try {
    // Serialize count-then-create per owner so parallel requests cannot all observe a count below the limit
    const createdOrg = await prisma.transaction(async (tx) => {
      // The team id arrives as route text, and Postgres reads many spellings of one uuid (letter case, braces, no
      // hyphens) as the same owner. Casting to uuid and back gives the one canonical spelling, so every spelling
      // takes the same lock - keyed on the raw text they would each get their own and race past the limit.
      // `count(*)` because pg_advisory_xact_lock returns void, which no codec decodes
      await tx.query(
        tx.raw.sql`SELECT count(*)::int AS "locked" FROM pg_advisory_xact_lock(hashtext(${ownerLockPrefix} || (${ownerId}::uuid)::text))`
          .returnsRow({ locked: 'pg/int4@1' })
          .build(),
      );

      const { total: currentCount } = await tx.orm.public.SalesforceCanvasOrg.where(ownerWhere(owner)).aggregate((aggregate) => ({
        total: aggregate.count(),
      }));
      if (currentCount >= getCanvasOrgLimit()) {
        throw new UserFacingError(
          `You have reached the limit of ${getCanvasOrgLimit()} authorized org${getCanvasOrgLimit() === 1 ? '' : 's'}. Remove the existing org or contact support if you need more.`,
        );
      }

      return tx.orm.public.SalesforceCanvasOrg.select(...CANVAS_ORG_FIELDS).create({
        organizationId: normalizedOrgId,
        instanceUrl: `https://${normalizedDomain}.my.salesforce.com`,
        myDomainBase: normalizedDomain,
        orgName: orgName?.trim() || null,
        isSandbox: false,
        status: SalesforceCanvasOrgStatusSchema.enum.ACTIVE,
        authorizedByUserId,
        ...(owner.type === 'team' ? { teamId: owner.teamId } : { jetstreamUserId: owner.userId }),
      });
    });
    return SalesforceCanvasOrgSchema.parse(createdOrg);
  } catch (ex) {
    if (isUniqueConstraintError(ex)) {
      throw new UserFacingError('This Salesforce org is already authorized for the Canvas app.');
    }
    throw ex;
  }
}

export async function updateCanvasOrg({
  owner,
  id,
  data,
}: {
  owner: CanvasOrgOwnerScope;
  id: string;
  data: { orgName?: string | null; status?: SalesforceCanvasOrgStatus };
}): Promise<SalesforceCanvasOrg> {
  const ownedCanvasOrg = prisma.orm.public.SalesforceCanvasOrg.where(ownerWhere(owner)).where({ id });
  const changes = {
    ...(data.orgName !== undefined ? { orgName: data.orgName?.trim() || null } : {}),
    ...(data.status !== undefined ? { status: data.status } : {}),
  };
  // The owner filter scopes the write so one tenant can never mutate another's record. An empty update writes
  // nothing and counts 0, so it cannot tell whether the record exists.
  if (Object.keys(changes).length > 0 && (await ownedCanvasOrg.updateAndCount(changes)) === 0) {
    throw new NotFoundError('Authorized org not found');
  }
  const canvasOrg = await ownedCanvasOrg.select(...CANVAS_ORG_FIELDS).first();
  if (!canvasOrg) {
    throw new NotFoundError('Authorized org not found');
  }
  return SalesforceCanvasOrgSchema.parse(canvasOrg);
}

export async function deleteCanvasOrg({ owner, id }: { owner: CanvasOrgOwnerScope; id: string }): Promise<void> {
  const count = await prisma.orm.public.SalesforceCanvasOrg.where(ownerWhere(owner)).where({ id }).deleteAndCount();
  if (count === 0) {
    throw new NotFoundError('Authorized org not found');
  }
}
