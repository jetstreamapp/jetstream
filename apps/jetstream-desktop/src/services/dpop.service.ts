import type { SalesforceOrgServer } from '@jetstream/desktop/types';
import { createDpopSigner, DpopKey, DpopSigner, generateDpopKey, getDpopKeyThumbprint, importDpopKeyPair } from '@jetstream/salesforce-api';
import { getErrorMessage } from '@jetstream/shared/utils';
import { DEFAULT_FEATURE_FLAGS } from '@jetstream/types';
import logger from 'electron-log';
import { z } from 'zod';
import {
  decryptTokenPortable,
  encryptTokenPortable,
  getAppData,
  getOrgDpop,
  getOrgDpopNonce,
  getOrgSessionId,
  updateOrgDpopNonce,
} from './persistence.service';

/**
 * DPoP for the desktop app's Salesforce connections.
 *
 * Each org gets its own key pair when it is connected. The key is stored with the org's tokens in the encrypted org
 * file, so a roaming or VDI profile takes it along, and the tokens it is bound to are useless without it.
 */

const JwkSchema = z.record(z.string(), z.unknown());

const StoredDpopKeySchema = z.object({
  privateJwk: JwkSchema,
  publicJwk: JwkSchema,
});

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

/** The values to save with a newly connected org's tokens */
export function serializeNewOrgDpop({ key, signer }: NewOrgDpop): Pick<SalesforceOrgServer, 'dpop' | 'dpopNonce'> {
  return { dpop: encryptTokenPortable(JSON.stringify(key)), dpopNonce: signer.getNonce() };
}

/**
 * The signer for a saved org, or undefined when its tokens are bearer tokens.
 *
 * The nonce is kept on the org, so every connection made for it shares the current one. A connection can outlive the
 * credentials it was made with (the org is reconnected, or another account signs in, while it waits for Salesforce). It
 * then keeps a late nonce to itself, as that belongs to tokens the org no longer has.
 */
export function getOrgDpopSigner(uniqueId: string): DpopSigner | undefined {
  const orgSessionId = getOrgSessionId();
  const storedDpop = getOrgDpop(uniqueId);
  if (!orgSessionId || !storedDpop) {
    return undefined;
  }
  const key = StoredDpopKeySchema.parse(JSON.parse(decryptTokenPortable(storedDpop))) as DpopKey;
  let latestNonce = getOrgDpopNonce(uniqueId) ?? undefined;

  const hasCurrentCredentials = () => getOrgSessionId() === orgSessionId && getOrgDpop(uniqueId) === storedDpop;

  return createDpopSigner(key, {
    get: () => (hasCurrentCredentials() ? (getOrgDpopNonce(uniqueId) ?? latestNonce) : latestNonce),
    set: (nonce) => {
      latestNonce = nonce;
      if (!hasCurrentCredentials() || nonce === getOrgDpopNonce(uniqueId)) {
        return;
      }
      try {
        updateOrgDpopNonce(uniqueId, nonce);
      } catch (ex) {
        logger.warn('[DPOP] Unable to save the nonce, other connections will have to request their own', getErrorMessage(ex));
      }
    },
  });
}
