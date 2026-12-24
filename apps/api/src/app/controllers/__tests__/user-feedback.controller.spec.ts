import type express from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UserFacingError } from '../../utils/error-handler';
import { sendUserFeedbackEmail } from '../user-feedback.controller';

const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  errorTracker: { error: vi.fn() },
  sendEmail: vi.fn(),
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: { VERSION: 'test', JETSTREAM_EMAIL_REPLY_TO: 'support@example.com' },
  getLogger: () => mocks.logger,
  logger: mocks.logger,
  errorTracker: mocks.errorTracker,
}));
vi.mock('@jetstream/auth/server', () => ({ getApiAddressFromReq: () => '203.0.113.10' }));
vi.mock('@jetstream/email', () => ({ sendUserFeedbackEmail: mocks.sendEmail }));

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const USER = { id: '0b1f6a3e-6c0e-4f0e-9d59-0d7c1a4f2b11', email: 'user@example.com' };

describe('sendUserFeedbackEmail controller', () => {
  let tempDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'feedback-spec-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function writeUpload(name: string, data: Buffer) {
    const filePath = path.join(tempDir, name);
    await fs.writeFile(filePath, data);
    return { path: filePath, originalname: `${name}.png`, mimetype: 'image/png' } as Express.Multer.File;
  }

  async function runController({
    files,
    body = { message: 'It broke' },
    user = USER,
  }: {
    files: Express.Multer.File[];
    body?: Record<string, unknown>;
    user?: typeof USER | null;
  }) {
    const req = { body, files, headers: {}, get: () => undefined, session: { user } } as unknown as express.Request;
    const res = { locals: { requestId: 'req-1' }, status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    const next = vi.fn();
    await sendUserFeedbackEmail(req, res as unknown as express.Response, next);
    return { res, next };
  }

  async function expectRemovedExactlyOnce(files: Express.Multer.File[]) {
    for (const file of files) {
      await expect(fs.access(file.path)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    // A second unlink of an already-removed file fails with ENOENT, which is logged and sent to the error tracker
    expect(mocks.errorTracker.error).not.toHaveBeenCalled();
    expect(mocks.logger.error).not.toHaveBeenCalledWith(expect.anything(), 'Error during cleanup of feedback attachments');
  }

  it('sends the sniffed attachments and removes the temp files on success', async () => {
    const files = [await writeUpload('one', PNG), await writeUpload('two', PNG)];

    const { res, next } = await runController({ files, body: { message: 'It broke', filenames: ['../shot.exe', 'two.png'] } });

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ success: true });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const attachments = mocks.sendEmail.mock.calls[0][4];
    expect(attachments).toEqual([
      { data: PNG, filename: 'shot.png', contentType: 'image/png' },
      { data: PNG, filename: 'two.png', contentType: 'image/png' },
    ]);
    await expectRemovedExactlyOnce(files);
  });

  it('rejects an attachment that is not an image, sends nothing, and removes every temp file once', async () => {
    const files = [await writeUpload('one', PNG), await writeUpload('two', Buffer.from('<html><script>alert(1)</script>'))];

    const { res, next } = await runController({ files });

    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBeInstanceOf(UserFacingError);
    await expectRemovedExactlyOnce(files);
  });

  it('reports a failed send instead of success and removes the temp files', async () => {
    const files = [await writeUpload('one', PNG)];
    mocks.sendEmail.mockRejectedValueOnce(Object.assign(new Error('mail provider unavailable'), { status: 401 }));

    const { res, next } = await runController({ files });

    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    const [error] = next.mock.calls[0];
    expect(error).toBeInstanceOf(UserFacingError);
    expect(error).toMatchObject({ status: 400, message: 'Your feedback could not be sent. Please try again.' });
    await expectRemovedExactlyOnce(files);
  });

  it('removes the temp files when the payload is invalid', async () => {
    const files = [await writeUpload('one', PNG)];

    const { res, next } = await runController({ files, body: { message: '' } });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(next).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    await expectRemovedExactlyOnce(files);
  });

  it('removes the temp files when there is no user', async () => {
    const files = [await writeUpload('one', PNG)];

    const { res } = await runController({ files, user: null });

    expect(res.status).toHaveBeenCalledWith(401);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    await expectRemovedExactlyOnce(files);
  });
});
