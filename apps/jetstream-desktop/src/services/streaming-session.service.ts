import { ApiConnection } from '@jetstream/salesforce-api';
import { getOrgDpop, getOrgSessionId } from './persistence.service';

/**
 * Credentials for Salesforce's streaming (CometD) endpoint, which the platform event monitor calls from the renderer.
 *
 * A bearer access token works there as is. A DPoP-bound one is refused at the handshake however it is presented, so
 * for those orgs the token is exchanged for a regular Salesforce session: the Single Access UI Bridge issues a
 * one-time frontdoor URL, and loading that URL starts a session whose id the streaming endpoint accepts. The session
 * id is only ever held here in the main process, where it is attached to the outgoing streaming requests.
 */

const FRONTDOOR_TIMEOUT_MS = 15_000;

/**
 * A session that has not carried a streaming request for this long is replaced instead of reused. An open
 * subscription polls at least every couple of minutes, which keeps both this timer and the Salesforce session alive,
 * while a session left over from an earlier visit may have timed out in Salesforce (the shortest setting is 15
 * minutes), which the streaming endpoint only reports inside a response body the main process never sees.
 */
const SESSION_IDLE_LIMIT_MS = 10 * 60 * 1000;

interface StreamingSession {
  sessionId: string;
  lastUsedAt: number;
}

const sessions = new Map<string, StreamingSession>();
const pendingSessions = new Map<string, Promise<string>>();

/** Covers the account and the org's credentials, so a session is never used for any other than those it was started with */
const getSessionKey = (uniqueId: string) => `${getOrgSessionId()}:${uniqueId}:${getOrgDpop(uniqueId)}`;

async function startSession(jetstreamConn: ApiConnection): Promise<string> {
  const frontdoorUrl = await jetstreamConn.org.getSingleAccessFrontdoorUrl();
  // The session cookie is set on the first response, and the redirect that follows leads to the Salesforce UI
  const response = await fetch(frontdoorUrl, { redirect: 'manual', signal: AbortSignal.timeout(FRONTDOOR_TIMEOUT_MS) });
  response.body?.cancel().catch(() => undefined);
  const sessionId = response.headers
    .getSetCookie()
    .map((cookie) => /^sid=([^;]+)/.exec(cookie)?.[1])
    .find(Boolean);
  if (!sessionId) {
    throw new Error('Salesforce did not start a session for platform events');
  }
  return sessionId;
}

/**
 * The token to send as `Authorization: Bearer` on a streaming request for this org. Only asynchronous when a session
 * has to be started first.
 */
export function getStreamingAccessToken(uniqueId: string, jetstreamConn: ApiConnection): string | Promise<string> {
  if (!getOrgDpop(uniqueId)) {
    return jetstreamConn.sessionInfo.accessToken;
  }
  const sessionKey = getSessionKey(uniqueId);
  const session = sessions.get(sessionKey);
  if (session && Date.now() - session.lastUsedAt < SESSION_IDLE_LIMIT_MS) {
    session.lastUsedAt = Date.now();
    return session.sessionId;
  }
  // A handshake and its first connect arrive together, they must not each start a session
  let pendingSession = pendingSessions.get(sessionKey);
  if (!pendingSession) {
    pendingSession = startSession(jetstreamConn)
      .then((sessionId) => {
        if (getSessionKey(uniqueId) !== sessionKey) {
          throw new Error('The account or the org connection changed while the session for platform events was started');
        }
        sessions.set(sessionKey, { sessionId, lastUsedAt: Date.now() });
        return sessionId;
      })
      .finally(() => pendingSessions.delete(sessionKey));
    pendingSessions.set(sessionKey, pendingSession);
  }
  return pendingSession;
}

/** Call when Salesforce refuses the session (a 401, or a refusal the renderer saw in a response body), so the next streaming request starts a new one */
export function invalidateStreamingSession(uniqueId: string): void {
  sessions.delete(getSessionKey(uniqueId));
}
