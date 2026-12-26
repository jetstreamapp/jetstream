import { prisma } from '@jetstream/api-config';
import { SessionData } from '@jetstream/auth/types';
import { escapeLikePattern } from '@jetstream/prisma';
import { expect } from '@playwright/test';

export async function verifyEmailLogEntryExists(email: string, subject: string) {
  // Some emails (e.g. password reset) are sent fire-and-forget, so the activity record may be written
  // shortly after the HTTP response returns. Poll instead of asserting immediately to avoid a race.
  await expect
    .poll(() => countEmailLogEntries(email, subject), {
      message: `Expected an email activity log entry with subject containing "${subject}" for ${email.toLowerCase()}`,
    })
    .toBeGreaterThan(0);
}

export async function getPasswordResetToken(email: string) {
  email = email.toLowerCase();
  return await prisma.orm.public.PasswordResetToken.where({ email })
    .where((resetToken) => resetToken.expiresAt.gt(new Date()))
    .first();
}

export async function hasPasswordResetToken(email: string, token: string) {
  email = email.toLowerCase();
  return !!(await prisma.orm.public.PasswordResetToken.where({ email, token }).first());
}

/** The failed-login counters of an account, for asserting what the lockout wrote */
export async function getUserLockoutState(email: string) {
  return await prisma.orm.public.User.where({ email: email.toLowerCase() }).select('failedLoginAttempts', 'lockedUntil').firstOrThrow();
}

/**
 * Counts delivery-log rows. Use this to assert an email was NOT sent - verifyEmailLogEntryExists
 * polls for presence and is the wrong tool for proving absence.
 */
export async function countEmailLogEntries(email: string, subject: string) {
  const { total } = await prisma.orm.public.EmailActivity.where({ email: email.toLowerCase() })
    .where((activity) => activity.subject.like(`%${escapeLikePattern(subject)}%`))
    .aggregate((aggregate) => ({ total: aggregate.count() }));
  return total;
}

export async function getPendingEmailChangeRequest(userId: string) {
  return await prisma.orm.public.EmailChangeRequest.where({ userId, status: 'PENDING' })
    .orderBy((request) => request.createdAt.desc())
    .first();
}

export async function getLatestEmailChangeRequest(userId: string) {
  return await prisma.orm.public.EmailChangeRequest.where({ userId })
    .orderBy((request) => request.createdAt.desc())
    .first();
}

export async function countExternalTokensForUser(userId: string) {
  const { total } = await prisma.orm.public.WebExtensionToken.where({ userId }).aggregate((aggregate) => ({ total: aggregate.count() }));
  return total;
}

export async function getUserSessionByEmail(email: string) {
  const [session] = await getUserSessionsByEmail(email);
  if (!session) {
    throw new Error(`No session found for ${email}`);
  }
  return session;
}

export async function getUserSessionsByEmail(email: string) {
  email = email.toLowerCase();
  // The ORM has no JSON path filter
  const sessionIds = await prisma.query(
    prisma.raw.sql`SELECT "sid" FROM "sessions" WHERE "sess"->'user'->>'email' = ${email}`.returnsRow({ sid: 'pg/text@1' }).build(),
  );
  const sessions = await prisma.orm.public.sessions.where((session) => session.sid.in(sessionIds.map(({ sid }) => sid))).all();
  return sessions.map(({ sess }) => sess as unknown as SessionData);
}

export async function getUserSessionById(sessionId: string) {
  const session = await prisma.orm.public.sessions.where({ sid: sessionId }).firstOrThrow();
  return session.sess as unknown as SessionData;
}

export async function getUserByEmail(email: string) {
  email = email.toLowerCase();
  return await prisma.orm.public.User.where({ email }).firstOrThrow();
}

export async function clearUserTosAcceptance(email: string) {
  email = email.toLowerCase();
  await prisma.orm.public.User.where({ email }).updateAndCount({ tosAcceptedVersion: null, tosAcceptedAt: null });
}
