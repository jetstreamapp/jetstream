import { ENV, getLogger } from '@jetstream/api-config';
import { getApiAddressFromReq } from '@jetstream/auth/server';
import { HTTP } from '@jetstream/shared/constants';
import express from 'express';
import z from 'zod';
import { cleanupFeedbackAttachments, handleUserFeedbackEmail, UserFeedbackPayloadSchema } from '../services/user-feedback.service';
import { UserFacingError } from '../utils/error-handler';

/**
 * Controller to handle user feedback submission
 * This is used for all platforms which is why it doesn't go through route helpers
 */
export const sendUserFeedbackEmail = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const user = req.externalAuth?.user || req.session.user;
  try {
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const ipAddress = getApiAddressFromReq(req);

    const parsedPayload = UserFeedbackPayloadSchema.safeParse({
      ...req.body,
      deviceId: req.get(HTTP.HEADERS.X_EXT_DEVICE_ID),
      ipAddress,
      requestId: res.locals?.requestId,
      serverVersion: ENV.VERSION,
      userAgent: req.headers['user-agent'],
      userEmail: user.email,
      userId: user.id,
    });

    if (!parsedPayload.success) {
      return res.status(400).json({ error: 'Invalid payload', details: z.treeifyError(parsedPayload.error) });
    }

    await handleUserFeedbackEmail(parsedPayload.data, req);

    res.json({ success: true });
  } catch (error) {
    if (error instanceof UserFacingError) {
      // An expected rejection (e.g. an attachment that is not an image), reported to the user as-is
      getLogger().warn({ err: error }, 'Feedback submission rejected');
    } else {
      getLogger().error({ err: error }, 'Error processing feedback submission');
    }
    next(error);
  } finally {
    // The only place the uploaded temp files are removed, so every way out of this handler removes them exactly once
    await cleanupFeedbackAttachments(req, {
      userEmail: user?.email ?? 'unknown',
      userId: user?.id ?? 'unknown',
      requestId: res.locals?.requestId,
    });
  }
};
