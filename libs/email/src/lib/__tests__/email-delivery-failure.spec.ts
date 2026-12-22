import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sendTeamInviteEmail, sendUserFeedbackEmail } from '../email';

const sendEmailMock = vi.hoisted(() => vi.fn());

vi.mock('@jetstream/api-config', () => ({
  ENV: { JETSTREAM_SERVER_URL: 'https://jetstream.example.com', JETSTREAM_EMAIL_REPLY_TO: 'support@example.com' },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  sendEmail: sendEmailMock,
}));

/** The callers of these release a cooldown or tell the user to retry, which only works when they learn about the failure */
describe('emails whose callers handle a delivery failure', () => {
  beforeEach(() => {
    sendEmailMock.mockReset();
    sendEmailMock.mockRejectedValue(new Error('mail provider unavailable'));
  });

  it('passes a failed team invitation on to the caller', async () => {
    await expect(
      sendTeamInviteEmail({ emailAddress: 'invitee@example.com', teamId: 'team-1', teamName: 'Acme', token: 'token', expiresInDays: 14 }),
    ).rejects.toThrow('mail provider unavailable');
  });

  it('passes failed user feedback on to the caller', async () => {
    await expect(sendUserFeedbackEmail('support@example.com', 'user-1', ['It broke'], 'It broke')).rejects.toThrow(
      'mail provider unavailable',
    );
  });
});
