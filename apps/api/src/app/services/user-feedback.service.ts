import { ENV, errorTracker, getLogger } from '@jetstream/api-config';
import { sendUserFeedbackEmail } from '@jetstream/email';
import { Request } from 'express';
import fs from 'node:fs/promises';
import z from 'zod';

export const MAX_FEEDBACK_ATTACHMENTS = 5;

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
    attachments.push({
      data: await fs.readFile(file.path),
      filename: filenames?.[i] || file.originalname,
      contentType: file.mimetype,
    });
    i++;
  }

  // Send email with feedback
  await sendUserFeedbackEmail(ENV.JETSTREAM_EMAIL_REPLY_TO, userId, feedbackContent, message.trim(), attachments);

  await cleanupFeedbackAttachments(req, {
    clientVersion,
    deviceId,
    filenames,
    serverVersion,
    type,
    userEmail,
    userId,
  });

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
