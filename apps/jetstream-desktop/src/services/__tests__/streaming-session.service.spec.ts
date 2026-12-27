import type { ApiConnection } from '@jetstream/salesforce-api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOrgDpop, getOrgSessionId } from '../persistence.service';
import { getStreamingAccessToken, invalidateStreamingSession } from '../streaming-session.service';

vi.mock('../persistence.service', () => ({
  getOrgDpop: vi.fn(() => 'encrypted-dpop'),
  getOrgSessionId: vi.fn(() => 'session-a'),
}));

const frontdoorUrl = 'https://acme.my.salesforce.com/secur/frontdoor.jsp?otp=one-time';
const getSingleAccessFrontdoorUrl = vi.fn(async () => frontdoorUrl);
const jetstreamConn = { sessionInfo: { accessToken: 'access-token' }, org: { getSingleAccessFrontdoorUrl } } as unknown as ApiConnection;

let sessionCount = 0;
const fetchMock = vi.fn(async () => {
  sessionCount++;
  const headers = new Headers();
  headers.append('set-cookie', 'BrowserId=abc; Path=/');
  headers.append('set-cookie', `sid=session-${sessionCount}; Path=/; Secure; HttpOnly`);
  return new Response(null, { status: 200, headers });
});

describe('getStreamingAccessToken', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getOrgSessionId).mockReturnValue('session-a');
    vi.mocked(getOrgDpop).mockReturnValue('encrypted-dpop');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('uses the access token as is for an org with bearer tokens', () => {
    vi.mocked(getOrgDpop).mockReturnValue(null);

    expect(getStreamingAccessToken('bearer-org', jetstreamConn)).toBe('access-token');
    expect(getSingleAccessFrontdoorUrl).not.toHaveBeenCalled();
  });

  it('exchanges a DPoP-bound token for a session id without following the frontdoor redirect', async () => {
    const sessionId = await getStreamingAccessToken('org-1', jetstreamConn);

    expect(sessionId).toMatch(/^session-\d+$/);
    expect(fetchMock).toHaveBeenCalledWith(frontdoorUrl, expect.objectContaining({ redirect: 'manual' }));
  });

  it('starts one session for requests that arrive together and then reuses it synchronously', async () => {
    const [first, second] = await Promise.all([
      getStreamingAccessToken('org-2', jetstreamConn),
      getStreamingAccessToken('org-2', jetstreamConn),
    ]);

    expect(first).toBe(second);
    expect(getSingleAccessFrontdoorUrl).toHaveBeenCalledTimes(1);
    expect(getStreamingAccessToken('org-2', jetstreamConn)).toBe(first);
  });

  it('replaces a session that sat idle, but not one that is kept in use', async () => {
    const first = await getStreamingAccessToken('org-3', jetstreamConn);

    // Polled every few minutes for longer than the idle limit in total
    for (let poll = 0; poll < 4; poll++) {
      vi.advanceTimersByTime(4 * 60 * 1000);
      expect(getStreamingAccessToken('org-3', jetstreamConn)).toBe(first);
    }

    vi.advanceTimersByTime(11 * 60 * 1000);
    expect(await getStreamingAccessToken('org-3', jetstreamConn)).not.toBe(first);
  });

  it('starts a new session after one was refused, and never shares one between accounts', async () => {
    const first = await getStreamingAccessToken('org-4', jetstreamConn);

    invalidateStreamingSession('org-4');
    const second = await getStreamingAccessToken('org-4', jetstreamConn);
    expect(second).not.toBe(first);

    vi.mocked(getOrgSessionId).mockReturnValue('session-b');
    expect(await getStreamingAccessToken('org-4', jetstreamConn)).not.toBe(second);
  });

  it('starts a new session after the org was reconnected', async () => {
    const first = await getStreamingAccessToken('org-6', jetstreamConn);

    vi.mocked(getOrgDpop).mockReturnValue('encrypted-dpop-of-new-key');

    expect(await getStreamingAccessToken('org-6', jetstreamConn)).not.toBe(first);
  });

  it.each([
    ['another account signs in', () => vi.mocked(getOrgSessionId).mockReturnValue('session-b')],
    ['the org is reconnected', () => vi.mocked(getOrgDpop).mockReturnValue('encrypted-dpop-of-new-key')],
    ['the org is removed', () => vi.mocked(getOrgDpop).mockReturnValue(null)],
  ])('does not hand out a session when %s while it is being started', async (_description, change) => {
    const pendingToken = getStreamingAccessToken('org-7', jetstreamConn);
    change();

    await expect(pendingToken).rejects.toThrow('changed while the session');
  });

  it('fails when Salesforce does not start a session, so the request is not sent without one', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

    await expect(getStreamingAccessToken('org-5', jetstreamConn)).rejects.toThrow('did not start a session');
  });
});
