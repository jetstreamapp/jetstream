/**
 * The team role middleware refreshes the membership held in the session. express-session saves the whole session
 * whenever its JSON changes, and that save carries the session as it was loaded at the start of the request, so a
 * needless write can land after a concurrent request's save and undo it (a step-up grant made a moment earlier, for
 * one). The stored session is jsonb, which hands keys back in its own order, so these run against that shape.
 */
import type express from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import teamRoutes from '../team.routes';

const findActiveTeamMembershipForRoles = vi.hoisted(() => vi.fn());

vi.mock('../../db/team.db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../db/team.db')>()),
  findActiveTeamMembershipForRoles,
}));

const TEAM_ID = '7eea4860-7ccd-46be-b28d-9220f7239369';

/** The role check that runs first on GET /:teamId */
function getTeamRoleMiddleware() {
  const layer = (teamRoutes as express.Router).stack.find(
    ({ route }) => route?.path === '/:teamId' && route.stack.some(({ method }) => method === 'get'),
  );
  const handler = layer?.route?.stack.find(({ method }) => method === 'get');
  if (!handler) {
    throw new Error('GET /:teamId not found');
  }
  return handler.handle as (req: unknown, res: unknown, next: express.NextFunction) => Promise<void>;
}

async function runAs(teamMembership: Record<string, string>) {
  const req = { params: { teamId: TEAM_ID }, path: `/${TEAM_ID}`, method: 'GET', session: { user: { id: 'user-1', teamMembership } } };
  const next = vi.fn();
  await getTeamRoleMiddleware()(req, {}, next);
  expect(next).toHaveBeenCalledWith();
  return req.session.user.teamMembership;
}

describe('team role middleware session membership', () => {
  beforeEach(() => {
    findActiveTeamMembershipForRoles.mockReset();
  });

  it('leaves an unchanged membership untouched, so the session is not saved', async () => {
    findActiveTeamMembershipForRoles.mockResolvedValue({ teamId: TEAM_ID, role: 'ADMIN', status: 'ACTIVE' });
    // jsonb order, which differs from Prisma's select order
    const loadedMembership = { role: 'ADMIN', status: 'ACTIVE', teamId: TEAM_ID };
    const serializedBefore = JSON.stringify(loadedMembership);

    const membershipAfter = await runAs(loadedMembership);

    expect(membershipAfter).toBe(loadedMembership);
    expect(JSON.stringify(membershipAfter)).toBe(serializedBefore);
  });

  it('updates the membership when the role changed', async () => {
    findActiveTeamMembershipForRoles.mockResolvedValue({ teamId: TEAM_ID, role: 'BILLING', status: 'ACTIVE' });

    const membershipAfter = await runAs({ role: 'ADMIN', status: 'ACTIVE', teamId: TEAM_ID });

    expect(membershipAfter).toEqual({ teamId: TEAM_ID, role: 'BILLING', status: 'ACTIVE' });
  });
});
