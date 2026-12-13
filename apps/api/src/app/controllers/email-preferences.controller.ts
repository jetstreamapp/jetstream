import { errorTracker, getLogger } from '@jetstream/api-config';
import { EMAIL_UNSUBSCRIBE_TOKEN_MAX_LENGTH, verifyEmailUnsubscribeToken } from '@jetstream/email';
import { z } from 'zod';
import * as userDbService from '../db/user.db';
import { UserFacingError } from '../utils/error-handler';
import { sendJson } from '../utils/response.handlers';
import { createRoute, RouteValidator } from '../utils/route.utils';

const TokenSchema = z.string().min(1).max(EMAIL_UNSUBSCRIBE_TOKEN_MAX_LENGTH);

export const routeDefinition = {
  updateEmailSubscriptionByToken: {
    controllerFn: () => updateEmailSubscriptionByToken,
    validators: {
      hasSourceOrg: false,
      // Expired and mangled links are routine on a public route, so only a failed write is reported (below)
      logErrorToBugTracker: false,
      // Mail providers send the one-click request with the token in the URL (RFC 8058)
      query: z.object({ token: TokenSchema.optional() }),
      /**
       * The unsubscribe page sends JSON. A one-click request carries only `List-Unsubscribe=One-Click`,
       * as a form or multipart body, so the body may be anything - or missing entirely.
       */
      body: z
        .object({
          token: TokenSchema.optional(),
          // Only the unsubscribe page sends this, for its "turn back on" button
          enabled: z.boolean().optional(),
        })
        .nullish(),
    } satisfies RouteValidator,
  },
};

/**
 * Unauthenticated by design: the recipient is usually someone who has stopped logging in. There is
 * also no CSRF check - a mail provider cannot send one, and the signed token is the entire
 * authorization, so a forged cross-site request without it can do nothing. The token only ever
 * toggles the one email preference in its scope and never creates or touches a session.
 */
const updateEmailSubscriptionByToken = createRoute(
  routeDefinition.updateEmailSubscriptionByToken.validators,
  async ({ query, body }, req, res) => {
    const payload = verifyEmailUnsubscribeToken(body?.token ?? query.token);
    if (!payload) {
      throw new UserFacingError('This link is invalid or has expired.');
    }

    const enabled = body?.enabled ?? false;
    // Exhaustive on purpose - a new scope has to decide which preference it controls
    switch (payload.scope) {
      case 'org-expiration': {
        const updated = await userDbService.setOrgExpirationEmailsEnabled(payload.userId, enabled).catch((error: unknown) => {
          errorTracker.error(error, req, { userId: payload.userId, scope: payload.scope, requestId: res.locals.requestId });
          throw error;
        });
        getLogger().info(
          { userId: payload.userId, scope: payload.scope, enabled, updated },
          '[EMAIL_PREFERENCES][TOKEN] Preference updated',
        );
        break;
      }
      default:
        payload.scope satisfies never;
        throw new UserFacingError('This link is invalid or has expired.');
    }

    // Identical whether or not the account still exists
    sendJson(res, { success: true, enabled });
  },
);
