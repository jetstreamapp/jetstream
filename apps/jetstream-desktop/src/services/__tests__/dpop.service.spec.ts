// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createNewOrgDpop,
  getOrgDpopSigner,
  isDpopEnabledForNewConnections,
  resetOrgDpopNonce,
  serializeNewOrgDpop,
} from '../dpop.service';
import { getAppData, getOrgDpop, getOrgSessionId, updateOrgDpop } from '../persistence.service';

vi.mock('electron-log', () => ({ default: { warn: vi.fn() } }));
vi.mock('../persistence.service', () => ({
  // Stands in for the portable encryption, which needs a signed-in session
  encryptTokenPortable: (value: string) => `encrypted:${value}`,
  decryptTokenPortable: (value: string) => value.replace(/^encrypted:/, ''),
  getAppData: vi.fn(() => ({})),
  getOrgDpop: vi.fn(),
  getOrgSessionId: vi.fn(() => 'session-a'),
  updateOrgDpop: vi.fn(),
}));

function decodeProof(proof: string) {
  const [header, payload] = proof
    .split('.')
    .slice(0, 2)
    .map((part) => JSON.parse(Buffer.from(part, 'base64url').toString()));
  return { header, payload };
}

/** A saved org's DPoP value, as the add-org flow would have stored it */
async function storeOrgDpop(nonce?: string) {
  const newOrgDpop = await createNewOrgDpop();
  if (nonce) {
    newOrgDpop.signer.setNonce(nonce);
  }
  vi.mocked(getOrgDpop).mockReturnValue(serializeNewOrgDpop(newOrgDpop));
  return newOrgDpop;
}

describe('isDpopEnabledForNewConnections', () => {
  it('is off until the feature flag turns it on', () => {
    expect(isDpopEnabledForNewConnections()).toBe(false);

    vi.mocked(getAppData).mockReturnValueOnce({ userProfile: { featureFlags: { 'desktop-dpop': true } } } as never);
    expect(isDpopEnabledForNewConnections()).toBe(true);
  });
});

describe('getOrgDpopSigner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getOrgSessionId).mockReturnValue('session-a');
  });

  it('returns nothing for an org with bearer tokens', () => {
    vi.mocked(getOrgDpop).mockReturnValue(null);

    expect(getOrgDpopSigner('bearer-org')).toBeUndefined();
  });

  it('signs with the stored key and starts from the stored nonce', async () => {
    const { thumbprint, key } = await storeOrgDpop('stored-nonce');

    const proof = await getOrgDpopSigner('org-1')!.createProof({ method: 'GET', url: 'https://acme.my.salesforce.com/services/data' });

    const { header, payload } = decodeProof(proof);
    expect(header.jwk).toEqual(key.publicJwk);
    expect(payload.nonce).toBe('stored-nonce');
    expect(thumbprint).toMatch(/^[\w-]{43}$/);
  });

  it('shares a new nonce with every other connection of the org and saves it', async () => {
    await storeOrgDpop('stored-nonce');
    const firstConnection = getOrgDpopSigner('org-2')!;
    const secondConnection = getOrgDpopSigner('org-2')!;

    firstConnection.setNonce('rotated-nonce');

    expect(secondConnection.getNonce()).toBe('rotated-nonce');
    expect(updateOrgDpop).toHaveBeenCalledTimes(1);
    expect(JSON.parse(vi.mocked(updateOrgDpop).mock.calls[0][1].replace(/^encrypted:/, ''))).toMatchObject({ nonce: 'rotated-nonce' });

    // Hearing the same nonce again is not a change worth another write
    secondConnection.setNonce('rotated-nonce');
    expect(updateOrgDpop).toHaveBeenCalledTimes(1);
  });

  it('does not save a nonce into another account once the signed-in account changed', async () => {
    await storeOrgDpop();
    const signer = getOrgDpopSigner('org-3')!;
    vi.mocked(getOrgSessionId).mockReturnValue('session-b');

    signer.setNonce('late-nonce');

    expect(updateOrgDpop).not.toHaveBeenCalled();
  });

  it('starts over from the nonce of the new tokens when the org is reconnected', async () => {
    await storeOrgDpop('old-nonce');
    getOrgDpopSigner('org-4')!.setNonce('newer-old-nonce');

    const reconnected = await storeOrgDpop('reconnect-nonce');
    resetOrgDpopNonce('org-4', reconnected);
    expect(getOrgDpopSigner('org-4')!.getNonce()).toBe('reconnect-nonce');

    // Reconnected with bearer tokens: nothing is left behind for a later DPoP connection to pick up
    resetOrgDpopNonce('org-4');
    await storeOrgDpop();
    expect(getOrgDpopSigner('org-4')!.getNonce()).toBeUndefined();
  });
});
