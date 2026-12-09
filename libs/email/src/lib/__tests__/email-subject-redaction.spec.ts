import { redactVerificationCodeFromSubject } from '@jetstream/shared/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sendEmailVerification, sendVerificationCode } from '../email';

const sendEmailMock = vi.hoisted(() => vi.fn());

vi.mock('@jetstream/api-config', () => ({
  ENV: { JETSTREAM_SERVER_URL: 'https://jetstream.example.com', JETSTREAM_EMAIL_REPLY_TO: 'support@example.com' },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  sendEmail: sendEmailMock,
}));

/**
 * Drift guard: the redactor matches subjects by pattern, so if either code-bearing subject is reworded
 * the code would silently start being stored again. These use the real senders to catch that.
 */
describe('code-bearing email subjects', () => {
  const code = '482913';

  beforeEach(() => {
    sendEmailMock.mockReset();
  });

  it.each([
    ['sendEmailVerification', () => sendEmailVerification('user@example.com', code, 48)],
    ['sendVerificationCode', () => sendVerificationCode('user@example.com', code, 10)],
  ])('%s still delivers the code in the subject and redacts it for storage', async (_name, send) => {
    await send();

    const { subject } = sendEmailMock.mock.calls[0][0];
    expect(subject).toContain(code);
    expect(redactVerificationCodeFromSubject(subject)).not.toContain(code);
  });
});
