import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sendOrgExpirationWarningEmail } from '../email';
import {
  createEmailUnsubscribeToken,
  EMAIL_UNSUBSCRIBE_TOKEN_DURATION_DAYS,
  verifyEmailUnsubscribeToken,
} from '../email-unsubscribe-token';

const sendEmailMock = vi.hoisted(() => vi.fn());
const envMock = vi.hoisted(() => ({
  JETSTREAM_SERVER_URL: 'https://jetstream.example.com',
  JETSTREAM_EMAIL_REPLY_TO: 'support@example.com',
  JETSTREAM_AUTH_SECRET: 'unit-test-auth-secret-at-least-32-characters',
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: envMock,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  sendEmail: sendEmailMock,
}));

const USER_ID = '8f6b1c7e-2f0a-4c57-9d4e-3b1a2c9d0e11';
const MS_PER_DAY = 1000 * 60 * 60 * 24;

/** Swaps one character for a different one so the result is always a changed, still-well-formed string */
function tamper(value: string, index: number) {
  return `${value.slice(0, index)}${value[index] === 'A' ? 'B' : 'A'}${value.slice(index + 1)}`;
}

describe('email unsubscribe token', () => {
  const now = new Date('2026-12-12T12:00:00.000Z');

  it('round-trips the user and scope', () => {
    const token = createEmailUnsubscribeToken({ userId: USER_ID, scope: 'org-expiration' }, now);

    expect(verifyEmailUnsubscribeToken(token, now)).toEqual({
      userId: USER_ID,
      scope: 'org-expiration',
      expiresAt: now.getTime() + EMAIL_UNSUBSCRIBE_TOKEN_DURATION_DAYS * MS_PER_DAY,
    });
  });

  it('accepts any well-formed user id, since the database column is not limited to RFC-versioned UUIDs', () => {
    const exampleUserId = 'aaaaaaaa-0000-0000-0000-aaaaaaaaaaaa';
    const token = createEmailUnsubscribeToken({ userId: exampleUserId, scope: 'org-expiration' }, now);

    expect(verifyEmailUnsubscribeToken(token, now)).toMatchObject({ userId: exampleUserId });
  });

  it('rejects a token whose payload was changed', () => {
    const [encodedPayload, signature] = createEmailUnsubscribeToken({ userId: USER_ID, scope: 'org-expiration' }, now).split('.');
    const otherUser = Buffer.from(
      JSON.stringify({ userId: '11111111-2222-4333-8444-555555555555', scope: 'org-expiration', expiresAt: now.getTime() + MS_PER_DAY }),
    ).toString('base64url');

    expect(verifyEmailUnsubscribeToken(`${otherUser}.${signature}`, now)).toBeNull();
    expect(verifyEmailUnsubscribeToken(`${tamper(encodedPayload, 5)}.${signature}`, now)).toBeNull();
  });

  it('rejects a token whose signature was changed', () => {
    const [encodedPayload, signature] = createEmailUnsubscribeToken({ userId: USER_ID, scope: 'org-expiration' }, now).split('.');

    expect(verifyEmailUnsubscribeToken(`${encodedPayload}.${tamper(signature, 3)}`, now)).toBeNull();
  });

  it('rejects an expired token', () => {
    const token = createEmailUnsubscribeToken({ userId: USER_ID, scope: 'org-expiration' }, now);
    const lastValidMoment = new Date(now.getTime() + EMAIL_UNSUBSCRIBE_TOKEN_DURATION_DAYS * MS_PER_DAY - 1);
    const expiredMoment = new Date(now.getTime() + EMAIL_UNSUBSCRIBE_TOKEN_DURATION_DAYS * MS_PER_DAY);

    expect(verifyEmailUnsubscribeToken(token, lastValidMoment)).not.toBeNull();
    expect(verifyEmailUnsubscribeToken(token, expiredMoment)).toBeNull();
  });

  it.each([undefined, null, 42, '', 'no-separator', 'a.b.c', '.signature', 'payload.', 'x'.repeat(600)])(
    'rejects malformed input %s',
    (token) => {
      expect(verifyEmailUnsubscribeToken(token, now)).toBeNull();
    },
  );
});

describe('sendOrgExpirationWarningEmail unsubscribe links', () => {
  beforeEach(() => {
    sendEmailMock.mockReset();
  });

  it('sends one-click unsubscribe headers and a body link, all carrying a token for that user', async () => {
    await sendOrgExpirationWarningEmail({
      emailAddress: 'user@example.com',
      userId: USER_ID,
      orgs: [
        {
          username: 'admin@acme.com',
          organizationId: '00D000000000000EAA',
          instanceUrl: 'https://acme.my.salesforce.com',
          daysUntilExpiration: 7,
        },
      ],
    });

    const message = sendEmailMock.mock.calls[0][0];
    expect(message['h:List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');

    const oneClickUrl = new URL(message['h:List-Unsubscribe'].replace(/^<|>$/g, ''));
    expect(`${oneClickUrl.origin}${oneClickUrl.pathname}`).toBe('https://jetstream.example.com/api/auth/email-unsubscribe');
    expect(verifyEmailUnsubscribeToken(oneClickUrl.searchParams.get('token'))).toMatchObject({ userId: USER_ID, scope: 'org-expiration' });

    // The body link goes to the page that asks for a click, never straight to the endpoint
    const bodyLink = /href="(https:\/\/jetstream\.example\.com\/unsubscribe\/\?token=[^"]+)"/.exec(message.html)?.[1];
    expect(bodyLink).toBeDefined();
    const bodyToken = new URL((bodyLink as string).replace(/&amp;/g, '&')).searchParams.get('token');
    expect(verifyEmailUnsubscribeToken(bodyToken)).toMatchObject({ userId: USER_ID, scope: 'org-expiration' });
    expect(message.html).toContain('/app/settings#notifications');
    expect(message.text).toContain('/unsubscribe/?token=');
  });
});
