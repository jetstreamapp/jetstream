import { describe, expect, it, vi } from 'vitest';
import { buildAttachmentFileName, detectImageType, UserFeedbackPayloadSchema } from '../user-feedback.service';

vi.mock('@jetstream/api-config', () => ({
  ENV: {},
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  errorTracker: { error: vi.fn() },
}));
vi.mock('@jetstream/email', () => ({ sendUserFeedbackEmail: vi.fn() }));

const basePayload = { message: 'It broke', userEmail: 'user@example.com', userId: '0b1f6a3e-6c0e-4f0e-9d59-0d7c1a4f2b11' };

describe('UserFeedbackPayloadSchema filenames', () => {
  it.each([
    [undefined, []],
    ['', []],
    ['one.png', ['one.png']],
    [
      ['one.png', 'two.png'],
      ['one.png', 'two.png'],
    ],
  ])('accepts %j', (filenames, expected) => {
    expect(UserFeedbackPayloadSchema.parse({ ...basePayload, filenames }).filenames).toEqual(expected);
  });

  it('rejects a huge sparse array (multipart field `filenames[4294967294]`) without walking it', () => {
    const filenames: string[] = [];
    filenames[4294967294] = 'x';

    const startedAt = performance.now();
    const result = UserFeedbackPayloadSchema.safeParse({ ...basePayload, filenames });

    expect(result.success).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });

  it('rejects more names than attachments are allowed, holes and non-strings', () => {
    const withHole: string[] = [];
    withHole[2] = 'x';

    expect(UserFeedbackPayloadSchema.safeParse({ ...basePayload, filenames: ['1', '2', '3', '4', '5', '6'] }).success).toBe(false);
    expect(UserFeedbackPayloadSchema.safeParse({ ...basePayload, filenames: withHole }).success).toBe(false);
    expect(UserFeedbackPayloadSchema.safeParse({ ...basePayload, filenames: [{ nested: 'x' }] }).success).toBe(false);
    expect(UserFeedbackPayloadSchema.safeParse({ ...basePayload, filenames: { a: 'x' } }).success).toBe(false);
  });
});

describe('attachment handling', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

  it('detects images from their bytes, not the declared type', () => {
    expect(detectImageType(PNG)?.contentType).toBe('image/png');
    expect(detectImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.extension).toBe('jpg');
    expect(detectImageType(Buffer.from('GIF89a'))?.contentType).toBe('image/gif');
    expect(detectImageType(Buffer.from('<html><script>alert(1)</script>'))).toBeNull();
    expect(detectImageType(Buffer.from('MZ\x90\x00'))).toBeNull();
  });

  it.each([
    ['invoice.pdf.exe', 'png', 'invoice.pdf.png'],
    ['..\\..\\evil/report.html', 'png', 'report.png'],
    ['name\u0000with\ncontrol.png', 'png', 'namewithcontrol.png'],
    ['', 'jpg', 'attachment-2.jpg'],
    [`${'a'.repeat(300)}.png`, 'png', `${'a'.repeat(100)}.png`],
  ])('builds a safe attachment name from %j', (requested, extension, expected) => {
    expect(buildAttachmentFileName(requested, extension, 2)).toBe(expected);
  });
});
