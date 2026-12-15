import { ENV } from '@jetstream/api-config';
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/** Each scope maps to exactly one email preference - a token can never change anything else on the account. */
export const EMAIL_UNSUBSCRIBE_SCOPES = ['org-expiration'] as const;
export type EmailUnsubscribeScope = (typeof EMAIL_UNSUBSCRIBE_SCOPES)[number];

/**
 * Long enough that the link in the last email of an org's 30 day lifecycle still works well after it
 * arrives, short enough that a mailbox archive does not hold a working link forever.
 */
export const EMAIL_UNSUBSCRIBE_TOKEN_DURATION_DAYS = 90;

/** A real token is well under this - anything longer is rejected before any work is done on it. */
export const EMAIL_UNSUBSCRIBE_TOKEN_MAX_LENGTH = 512;
const MS_PER_DAY = 1000 * 60 * 60 * 24;

const PayloadSchema = z.object({
  // Format only: the signature already authenticates the payload, and not every user id is an RFC-versioned UUID
  userId: z.guid(),
  scope: z.enum(EMAIL_UNSUBSCRIBE_SCOPES),
  expiresAt: z.number().int().positive(),
});

export type EmailUnsubscribeTokenPayload = z.infer<typeof PayloadSchema>;

let signingKey: Buffer | undefined;

/**
 * Derived from JETSTREAM_AUTH_SECRET instead of using it directly, so a token signed here can never be
 * replayed as anything else that secret signs. The api server (which verifies) and cron-tasks (which
 * signs) must therefore be deployed with the same JETSTREAM_AUTH_SECRET.
 */
function getSigningKey(): Buffer {
  if (!signingKey) {
    signingKey = Buffer.from(hkdfSync('sha256', ENV.JETSTREAM_AUTH_SECRET, '', 'jetstream:email-unsubscribe:v1', 32));
  }
  return signingKey;
}

function sign(encodedPayload: string): Buffer {
  return createHmac('sha256', getSigningKey()).update(encodedPayload).digest();
}

/**
 * Stateless signed token for the unsubscribe links in an email. It only identifies the user and the
 * one preference it may change - it is not a credential and never creates a session.
 */
export function createEmailUnsubscribeToken({ userId, scope }: { userId: string; scope: EmailUnsubscribeScope }, now = new Date()): string {
  const payload: EmailUnsubscribeTokenPayload = {
    userId,
    scope,
    expiresAt: now.getTime() + EMAIL_UNSUBSCRIBE_TOKEN_DURATION_DAYS * MS_PER_DAY,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encodedPayload}.${sign(encodedPayload).toString('base64url')}`;
}

/** Returns the payload of a correctly signed, unexpired token - otherwise null, without saying why. */
export function verifyEmailUnsubscribeToken(token: unknown, now = new Date()): EmailUnsubscribeTokenPayload | null {
  if (typeof token !== 'string' || token.length > EMAIL_UNSUBSCRIBE_TOKEN_MAX_LENGTH) {
    return null;
  }
  const [encodedPayload, encodedSignature, ...rest] = token.split('.');
  if (!encodedPayload || !encodedSignature || rest.length > 0) {
    return null;
  }

  const expectedSignature = sign(encodedPayload);
  const signature = Buffer.from(encodedSignature, 'base64url');
  if (signature.length !== expectedSignature.length || !timingSafeEqual(signature, expectedSignature)) {
    return null;
  }

  try {
    const payload = PayloadSchema.parse(JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')));
    return payload.expiresAt > now.getTime() ? payload : null;
  } catch {
    return null;
  }
}
