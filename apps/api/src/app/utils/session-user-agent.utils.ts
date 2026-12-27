import { getLogger } from '@jetstream/api-config';
import { checkUserAgentSimilarity, notifySessionsRevoked } from '@jetstream/auth/server';
import type { SessionData } from '@jetstream/auth/types';
import type * as express from 'express';

type UserAgentSession = Partial<Pick<SessionData, 'userAgent' | 'isScannerSession'>>;

/**
 * Whether a request comes from the browser the session was created in. A newer version of the same browser is accepted.
 * Sessions that never recorded a User-Agent are accepted, and so are scanner sessions (minted by scanner.routes.ts
 * behind TEST_ENABLE_SCANNER_ROUTES + non-production server URL + basic auth), so scanners that rotate their
 * User-Agent do not self-destruct their session.
 */
export function isSessionUserAgentAllowed(session: UserAgentSession, userAgent: string | undefined): boolean {
  if (!session.userAgent || session.userAgent === userAgent || session.isScannerSession) {
    return true;
  }
  // The similarity check throws for an empty User-Agent
  return !!userAgent && checkUserAgentSimilarity(session.userAgent, userAgent);
}

/**
 * Ends a session that is used from a different browser than the one it was created in, along with its open sockets.
 * Returns true when it was ended, in which case the request must be answered as unauthenticated.
 */
export async function endSessionIfUserAgentChanged(req: Pick<express.Request, 'session' | 'get'>): Promise<boolean> {
  const { session } = req;
  const userAgent = req.get('User-Agent');
  if (isSessionUserAgentAllowed(session, userAgent)) {
    return false;
  }
  getLogger().warn(`[AUTH][UNAUTHORIZED] User-Agent mismatch: ${session.userAgent} !== ${userAgent}`);
  const sessionId = session.id;
  await new Promise<void>((resolve) => {
    session.destroy((err) => {
      if (err) {
        getLogger().error({ err }, '[AUTH][UNAUTHORIZED][ERROR] Error destroying session');
      }
      // TODO: Send email to user about potential suspicious activity
      resolve();
    });
  });
  notifySessionsRevoked({ type: 'session', sessionId });
  return true;
}
