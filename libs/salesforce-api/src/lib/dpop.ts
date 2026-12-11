/**
 * DPoP (RFC 9449) support for Salesforce connections: a token is bound to a key pair at authorization, and every request
 * made with it carries a single-use proof signed with that key.
 *
 * Uses the Web Crypto API only, so it runs in Node, Electron and browsers alike.
 */

/** An ES256 (P-256) key pair as JSON Web Keys, which is how it is stored alongside the org's tokens */
export interface DpopKey {
  privateJwk: JsonWebKey;
  publicJwk: JsonWebKey;
}

export interface DpopProofRequest {
  method: string;
  /** The request URL. The query string and fragment are dropped, as the proof covers the origin and path only */
  url: string;
  /** Omitted for token endpoint requests, where there is no access token to bind the proof to yet */
  accessToken?: string;
}

export interface DpopSigner {
  /** A new proof for one request. A proof is single use, so every attempt (retry, redirect hop) needs its own */
  createProof(request: DpopProofRequest): Promise<string>;
  /** Records the nonce from a `DPoP-Nonce` response header, to be sent in every proof from now on */
  setNonce(nonce: string): void;
  getNonce(): string | undefined;
}

/**
 * Where the server-issued nonce is kept. Salesforce only issues a nonce from the token endpoint and then requires it on
 * every API request, so it has to outlive a single connection object.
 */
export interface DpopNonceStore {
  get(): string | undefined;
  set(nonce: string): void;
}

export const DPOP_NONCE_HEADER = 'DPoP-Nonce';
/** OAuth error from the token endpoint when the proof needs the nonce sent in the `DPoP-Nonce` response header */
export const DPOP_NONCE_ERROR = 'use_dpop_nonce';

const KEY_ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGN_ALGORITHM = { name: 'ECDSA', hash: 'SHA-256' } as const;

const textEncoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const base64UrlEncodeJson = (value: unknown) => base64UrlEncode(textEncoder.encode(JSON.stringify(value)));

async function sha256Base64Url(value: string): Promise<string> {
  return base64UrlEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', textEncoder.encode(value))));
}

/** Only the members that identify the public key; anything else in a stored JWK is left out of proofs and thumbprints */
function toPublicJwk({ crv, kty, x, y }: JsonWebKey): JsonWebKey {
  return { crv, kty, x, y };
}

export async function generateDpopKey(): Promise<DpopKey> {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(KEY_ALGORITHM, true, ['sign', 'verify']);
  const [privateJwk, publicJwk] = await Promise.all([
    crypto.subtle.exportKey('jwk', privateKey),
    crypto.subtle.exportKey('jwk', publicKey),
  ]);
  return { privateJwk, publicJwk: toPublicJwk(publicJwk) };
}

/** The key pair as `CryptoKey`s, for OAuth libraries that sign the proofs themselves */
export async function importDpopKeyPair({ privateJwk, publicJwk }: DpopKey): Promise<CryptoKeyPair> {
  const [privateKey, publicKey] = await Promise.all([
    crypto.subtle.importKey('jwk', privateJwk, KEY_ALGORITHM, false, ['sign']),
    crypto.subtle.importKey('jwk', toPublicJwk(publicJwk), KEY_ALGORITHM, true, ['verify']),
  ]);
  return { privateKey, publicKey };
}

/** RFC 7638 thumbprint of the public key, sent as `dpop_jkt` on the authorize request */
export function getDpopKeyThumbprint({ publicJwk }: Pick<DpopKey, 'publicJwk'>): Promise<string> {
  const { crv, kty, x, y } = publicJwk;
  // Members must be in lexicographic order with no whitespace
  return sha256Base64Url(JSON.stringify({ crv, kty, x, y }));
}

export function createDpopSigner(key: DpopKey, nonceStore?: DpopNonceStore): DpopSigner {
  let currentNonce: string | undefined;
  const nonces: DpopNonceStore = nonceStore ?? {
    get: () => currentNonce,
    set: (nonce) => {
      currentNonce = nonce;
    },
  };
  let signingKey: Promise<CryptoKey> | undefined;
  const getSigningKey = () => {
    signingKey ??= crypto.subtle.importKey('jwk', key.privateJwk, KEY_ALGORITHM, false, ['sign']);
    return signingKey;
  };

  return {
    getNonce: () => nonces.get(),
    setNonce: (nonce) => nonces.set(nonce),
    createProof: async ({ method, url, accessToken }) => {
      const { origin, pathname } = new URL(url);
      const nonce = nonces.get();
      const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: toPublicJwk(key.publicJwk) };
      const payload = {
        jti: crypto.randomUUID(),
        htm: method.toUpperCase(),
        htu: `${origin}${pathname}`,
        iat: Math.floor(Date.now() / 1000),
        ...(accessToken ? { ath: await sha256Base64Url(accessToken) } : {}),
        ...(nonce ? { nonce } : {}),
      };
      const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(payload)}`;
      // Web Crypto returns the raw `r || s` signature that JWS expects for ES256
      const signature = await crypto.subtle.sign(SIGN_ALGORITHM, await getSigningKey(), textEncoder.encode(signingInput));
      return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
    },
  };
}

/** Keeps the nonce from a response, if it sent one. Only the token endpoint does, but reading it everywhere is harmless */
export function captureDpopNonce(dpop: DpopSigner, response: { headers: { get(name: string): string | null } }): void {
  const nonce = response.headers.get(DPOP_NONCE_HEADER);
  if (nonce) {
    dpop.setNonce(nonce);
  }
}

export type BulkProofScheme = 'http' | 'https';

const BULK_V1_PATH_PREFIX = '/services/async/';

export function isBulkV1Url(url: string): boolean {
  return new URL(url).pathname.startsWith(BULK_V1_PATH_PREFIX);
}

/**
 * Bulk API 1.0 validates the proof against the `http://` form of the request URL even though the request is made over
 * https, and rejects a proof for the real `https://` URL. That looks unintended, so the scheme that last worked is
 * remembered and the adapter tries the other one when a Bulk request is refused.
 */
let bulkProofScheme: BulkProofScheme = 'http';

export const getBulkProofScheme = () => bulkProofScheme;

export function setBulkProofScheme(scheme: BulkProofScheme): void {
  bulkProofScheme = scheme;
}

export const getOtherBulkProofScheme = (scheme: BulkProofScheme): BulkProofScheme => (scheme === 'http' ? 'https' : 'http');

const SOAP_SESSION_HEADER_REGEX = /<((?:\w+:)?)SessionHeader>[\s\S]*?<\/(?:\w+:)?SessionHeader>/;

interface SignableRequest {
  method?: string;
  body?: unknown;
  headers: Record<string, string>;
}

/**
 * Adds the bound access token and a proof for this exact request.
 *
 * REST and Bulk take them as HTTP headers. SOAP authenticates from the envelope, where the proof goes in a
 * `DpopProofHeader` next to the `SessionHeader` (and in its namespace) instead.
 */
export async function signRequestWithDpop<T extends SignableRequest>(
  dpop: DpopSigner,
  { accessToken, url, bulkScheme = bulkProofScheme }: { accessToken: string; url: string; bulkScheme?: BulkProofScheme },
  request: T,
): Promise<T> {
  const proofUrl = isBulkV1Url(url) ? url.replace(/^https?:/, `${bulkScheme}:`) : url;
  const proof = await dpop.createProof({ method: request.method || 'GET', url: proofUrl, accessToken });
  if (typeof request.body === 'string' && SOAP_SESSION_HEADER_REGEX.test(request.body)) {
    const body = request.body.replace(
      SOAP_SESSION_HEADER_REGEX,
      (sessionHeader, prefix: string) =>
        `${sessionHeader}<${prefix}DpopProofHeader><${prefix}proof>${proof}</${prefix}proof></${prefix}DpopProofHeader>`,
    );
    return { ...request, body };
  }
  return { ...request, headers: { ...request.headers, Authorization: `DPoP ${accessToken}`, DPoP: proof } };
}
