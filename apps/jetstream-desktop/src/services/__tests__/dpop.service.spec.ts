// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNewOrgDpop, getOrgDpopSigner, isDpopEnabledForNewConnections, serializeNewOrgDpop } from '../dpop.service';
import { getAppData, getOrgSessionId, updateOrgDpopNonce } from '../persistence.service';

/** The one org in the store, as persistence.service would have it */
const storedOrg = vi.hoisted(() => ({}) as { dpop?: string | null; dpopNonce?: string | null });

vi.mock('electron-log', () => ({ default: { warn: vi.fn() } }));
vi.mock('../persistence.service', () => ({
  // Stands in for the portable encryption, which needs a signed-in session
  encryptTokenPortable: (value: string) => `encrypted:${value}`,
  decryptTokenPortable: (value: string) => value.replace(/^encrypted:/, ''),
  getAppData: vi.fn(() => ({})),
  getOrgDpop: () => storedOrg.dpop ?? null,
  getOrgDpopNonce: () => storedOrg.dpopNonce ?? null,
  getOrgSessionId: vi.fn(() => 'session-a'),
  updateOrgDpopNonce: vi.fn((_uniqueId: string, dpopNonce: string) => {
    storedOrg.dpopNonce = dpopNonce;
  }),
}));

function decodeProof(proof: string) {
  const [header, payload] = proof
    .split('.')
    .slice(0, 2)
    .map((part) => JSON.parse(Buffer.from(part, 'base64url').toString()));
  return { header, payload };
}

/** Saves the org with a new key, as the add-org flow does when it is connected and every time it is reconnected */
async function storeOrgDpop(nonce?: string) {
  const newOrgDpop = await createNewOrgDpop();
  if (nonce) {
    newOrgDpop.signer.setNonce(nonce);
  }
  const { dpop, dpopNonce } = serializeNewOrgDpop(newOrgDpop);
  Object.assign(storedOrg, { dpop, dpopNonce });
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
    Object.assign(storedOrg, { dpop: null, dpopNonce: null });
  });

  it('returns nothing for an org with bearer tokens', () => {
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
    expect(updateOrgDpopNonce).toHaveBeenCalledExactlyOnceWith('org-2', 'rotated-nonce');

    // Hearing the same nonce again is not a change worth another write
    secondConnection.setNonce('rotated-nonce');
    expect(updateOrgDpopNonce).toHaveBeenCalledTimes(1);
  });

  it('does not save a nonce into another account once the signed-in account changed', async () => {
    await storeOrgDpop();
    const signer = getOrgDpopSigner('org-3')!;
    vi.mocked(getOrgSessionId).mockReturnValue('session-b');

    signer.setNonce('late-nonce');

    expect(updateOrgDpopNonce).not.toHaveBeenCalled();
  });

  it.each([
    ['another key', () => storeOrgDpop('reconnect-nonce')],
    ['bearer tokens', async () => Object.assign(storedOrg, { dpop: null, dpopNonce: null })],
  ])('leaves the org alone when a late nonce arrives after it was reconnected with %s', async (_description, reconnect) => {
    await storeOrgDpop('old-nonce');
    const staleSigner = getOrgDpopSigner('org-4')!;
    await reconnect();
    const reconnectedOrg = { ...storedOrg };

    staleSigner.setNonce('late-nonce');

    expect(storedOrg).toEqual(reconnectedOrg);
    expect(updateOrgDpopNonce).not.toHaveBeenCalled();
    // The request that is still running can finish with it
    expect(staleSigner.getNonce()).toBe('late-nonce');
  });

  it('keeps using a nonce that could not be saved', async () => {
    await storeOrgDpop('stored-nonce');
    Object.assign(storedOrg, { dpopNonce: null });
    const signer = getOrgDpopSigner('org-5')!;
    vi.mocked(updateOrgDpopNonce).mockImplementationOnce(() => {
      throw new Error('disk full');
    });

    signer.setNonce('new-nonce');

    expect(signer.getNonce()).toBe('new-nonce');
  });
});
