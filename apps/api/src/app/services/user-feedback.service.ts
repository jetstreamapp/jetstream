import { ENV, errorTracker, getLogger } from '@jetstream/api-config';
import { sendUserFeedbackEmail } from '@jetstream/email';
import { Request } from 'express';
import fs from 'node:fs/promises';
import z from 'zod';
import { UserFacingError } from '../utils/error-handler';

export const MAX_FEEDBACK_ATTACHMENTS = 5;

const IMAGE_SIGNATURES = [
  { contentType: 'image/png', extension: 'png', bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { contentType: 'image/jpeg', extension: 'jpg', bytes: [0xff, 0xd8, 0xff] },
  { contentType: 'image/gif', extension: 'gif', bytes: [0x47, 0x49, 0x46, 0x38] },
] as const;

/**
 * The upload filter only sees the Content-Type the client wrote on the part, so the bytes decide what a file is.
 * Anything that is not really a PNG, JPEG or GIF is refused instead of being forwarded to the support inbox.
 */
export function detectImageType(data: Buffer) {
  return IMAGE_SIGNATURES.find(({ bytes }) => bytes.every((byte, index) => data[index] === byte)) ?? null;
}

/** Keeps the uploader's name readable but drops paths and control characters, and forces the extension to the real type. */
export function buildAttachmentFileName(requestedName: string | undefined, extension: string, position: number) {
  const baseName = (requestedName || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .split(/[\\/]/)
    .pop()
    ?.replace(/\.[^.]*$/, '')
    .trim()
    .slice(0, 100);
  return `${baseName || `attachment-${position}`}.${extension}`;
}

/**
 * Multipart field names use bracket notation, so `filenames[4294967294]` arrives as a sparse array with billions of
 * empty slots. The length is checked before anything walks the array, which is why this is not `z.string().array()`.
 */
function isFilenameList(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > MAX_FEEDBACK_ATTACHMENTS) {
    return false;
  }
  // Array.from visits empty slots (as undefined), unlike every()
  return Array.from(value).every((filename) => typeof filename === 'string' && filename.length <= 255);
}

export const UserFeedbackPayloadSchema = z.object({
  // Populated client-side
  canFeatureTestimonial: z
    .string()
    .optional()
    .transform((val) => val === 'true'),
  clientVersion: z.string().optional(),
  filenames: z
    .union([
      z
        .string()
        .max(255)
        .transform((val) => (val ? [val] : [])),
      z.custom<string[]>(isFilenameList, { error: 'Invalid filenames' }),
    ])
    .default([]),
  language: z.string().optional(),
  message: z.string().min(1, { error: 'Message is required' }).max(5000, { error: 'Message must be at most 5000 characters long' }),
  type: z.enum(['bug', 'feature', 'other', 'testimonial']).default('other'),
  url: z.string().optional(),
  // Populated server-side
  deviceId: z.string().optional(),
  ipAddress: z.string().optional(),
  requestId: z.string().optional(),
  serverVersion: z.string().optional(),
  userAgent: z.string().optional(),
  userEmail: z.email(),
  userId: z.uuid(),
});
type UserFeedbackPayload = z.infer<typeof UserFeedbackPayloadSchema>;

/**
 * Sends the feedback email. The uploaded temp files are NOT removed here: the caller removes them once, whichever way
 * this returns (see the controller), so a rejected attachment or a failed send cannot leave files behind or delete twice.
 */
export async function handleUserFeedbackEmail(
  {
    canFeatureTestimonial,
    clientVersion,
    deviceId,
    filenames,
    ipAddress,
    language,
    message,
    requestId,
    serverVersion,
    type,
    userAgent,
    url,
    userEmail,
    userId,
  }: UserFeedbackPayload,
  req: Request,
) {
  message = message.trim();
  // Build the email content with feedback details
  const feedbackContent: string[] = [
    message,
    `Feedback Type: ${type || 'Not specified'}`,
    `userEmail: ${userEmail}`,
    `clientVersion: ${clientVersion || 'unspecified'}`,
    `serverVersion: ${serverVersion || 'unspecified'}`,
    `userAgent: ${userAgent || 'unspecified'}`,
    `url: ${url || 'unspecified'}`,
    `ipAddress: ${ipAddress || 'unspecified'}`,
    `deviceId: ${deviceId || 'unspecified'}`,
    `language: ${language || 'unspecified'}`,
    `requestId: ${requestId || 'unspecified'}`,
  ];
  if (type === 'testimonial' && canFeatureTestimonial) {
    feedbackContent.push('✅ User has granted permission to feature this testimonial');
  }

  const files = (req.files as Express.Multer.File[] | undefined) || [];

  // Prepare attachments from uploaded files
  // NOTE: ideally we would have the ability to stream the files to avoid loading them all into memory
  // but this is unsupported by the email service provider
  const attachments: { data: Buffer; filename: string; contentType: string }[] = [];
  let i = 0;
  for (const file of files) {
    const data = await fs.readFile(file.path);
    const detectedType = detectImageType(data);
    if (!detectedType) {
      throw new UserFacingError('Only image files are allowed');
    }
    attachments.push({
      data,
      filename: buildAttachmentFileName(filenames?.[i] || file.originalname, detectedType.extension, i + 1),
      contentType: detectedType.contentType,
    });
    i++;
  }

  // Send email with feedback
  try {
    await sendUserFeedbackEmail(ENV.JETSTREAM_EMAIL_REPLY_TO, userId, feedbackContent, message.trim(), attachments);
  } catch {
    // Already logged with its cause. The provider's own error is not passed on because its status would become ours
    throw new UserFacingError('Your feedback could not be sent. Please try again.');
  }

  getLogger().info({ userId, feedbackType: type, hasAttachments: !!files?.length }, 'User feedback submitted');
}

export async function cleanupFeedbackAttachments(req: Request, loggerInfo: Record<string, unknown>) {
  try {
    const files = (req.files as Express.Multer.File[] | undefined) || [];
    if (!files?.length) {
      return;
    }
    const filePaths = files.map((file) => file.path);
    // Clean up temp files
    const results = await Promise.allSettled(filePaths.map((path) => fs.unlink(path)));
    if (results.some((result) => result.status === 'rejected')) {
      throw new Error('Error deleting one or more temp feedback attachment files');
    }
    getLogger().info({ filePaths, ...loggerInfo }, 'Temp feedback attachment files cleaned up');
  } catch (ex) {
    getLogger().error({ err: ex, ...loggerInfo }, 'Error during cleanup of feedback attachments');
    errorTracker.error('Error during cleanup of feedback attachments', req, ex, {
      context: `user-feedback.service#cleanupFeedbackAttachments`,
      ...loggerInfo,
      userId: req.session.user?.id,
    });
  }
}
