import { createDpopSigner, DpopKey, DpopSigner, generateDpopKey, getDpopKeyThumbprint, importDpopKeyPair } from '@jetstream/salesforce-api';
import { getErrorMessage } from '@jetstream/shared/utils';
import { DEFAULT_FEATURE_FLAGS } from '@jetstream/types';
import logger from 'electron-log';
import { z } from 'zod';
import { decryptTokenPortable, encryptTokenPortable, getAppData, getOrgDpop, getOrgSessionId, updateOrgDpop } from './persistence.service';

/**
 * DPoP for the desktop app's Salesforce connections.
 *
 * Each org gets its own key pair when it is connected. The key is stored with the org's tokens in the encrypted org
 * file, so a roaming or VDI profile takes it along, and the tokens it is bound to are useless without it.
 */

const JwkSchema = z.record(z.string(), z.unknown());

const StoredOrgDpopSchema = z.object({
  privateJwk: JwkSchema,
  publicJwk: JwkSchema,
  /** Last nonce Salesforce issued. API requests are refused without it and only the token endpoint hands one out. */
  nonce: z.string().nullish(),
});

/**
 * The current nonce of each org, shared by every connection made for it. A connection object lives for one request,
 * so a nonce kept on it would be lost, and another connection's copy would go stale as soon as one of them refreshed.
 */
const ORG_NONCES = new Map<string, string>();

const getNonceKey = (orgSessionId: string, uniqueId: string) => `${orgSessionId}:${uniqueId}`;

/** Whether orgs that are connected or reconnected from now on get DPoP-bound tokens */
export function isDpopEnabledForNewConnections(): boolean {
  return getAppData().userProfile?.featureFlags?.['desktop-dpop'] ?? DEFAULT_FEATURE_FLAGS['desktop-dpop'];
}

/** The key for an org that is being connected, before there is a saved org to keep it with */
export interface NewOrgDpop {
  key: DpopKey;
  /** `dpop_jkt` for the authorize request */
  thumbprint: string;
  /** For the OAuth library, which signs the token request itself */
  keyPair: CryptoKeyPair;
  signer: DpopSigner;
}

export async function createNewOrgDpop(): Promise<NewOrgDpop> {
  const key = await generateDpopKey();
  const [thumbprint, keyPair] = await Promise.all([getDpopKeyThumbprint(key), importDpopKeyPair(key)]);
  return { key, thumbprint, keyPair, signer: createDpopSigner(key) };
}

function encryptOrgDpop(key: DpopKey, nonce: string | undefined): string {
  const storedOrgDpop: DpopKey & { nonce?: string } = { ...key, nonce };
  return encryptTokenPortable(JSON.stringify(storedOrgDpop));
}

/** The value to save with a newly connected org's tokens */
export function serializeNewOrgDpop({ key, signer }: NewOrgDpop): string {
  return encryptOrgDpop(key, signer.getNonce());
}

/**
 * Call once a connected org has been saved, so its connections start from the nonce its tokens were issued with and
 * not from one left over from the tokens they replaced.
 */
export function resetOrgDpopNonce(uniqueId: string, newOrgDpop?: NewOrgDpop): void {
  const orgSessionId = getOrgSessionId();
  if (!orgSessionId) {
    return;
  }
  const nonce = newOrgDpop?.signer.getNonce();
  if (nonce) {
    ORG_NONCES.set(getNonceKey(orgSessionId, uniqueId), nonce);
  } else {
    ORG_NONCES.delete(getNonceKey(orgSessionId, uniqueId));
  }
}

/** The signer for a saved org, or undefined when its tokens are bearer tokens */
export function getOrgDpopSigner(uniqueId: string): DpopSigner | undefined {
  const orgSessionId = getOrgSessionId();
  const storedDpop = getOrgDpop(uniqueId);
  if (!orgSessionId || !storedDpop) {
    return undefined;
  }
  const { nonce: storedNonce, ...storedKey } = StoredOrgDpopSchema.parse(JSON.parse(decryptTokenPortable(storedDpop)));
  const key = storedKey as DpopKey;
  const nonceKey = getNonceKey(orgSessionId, uniqueId);

  const getNonce = () => ORG_NONCES.get(nonceKey) ?? storedNonce ?? undefined;

  return createDpopSigner(key, {
    get: getNonce,
    set: (nonce) => {
      if (nonce === getNonce()) {
        return;
      }
      ORG_NONCES.set(nonceKey, nonce);
      // Saved as well so the next launch does not have to spend a token refresh just to learn the nonce
      try {
        if (getOrgSessionId() === orgSessionId) {
          updateOrgDpop(uniqueId, encryptOrgDpop(key, nonce));
        }
      } catch (ex) {
        logger.warn('[DPOP] Unable to save the nonce, it is kept in memory for this session', getErrorMessage(ex));
      }
    },
  });
}
