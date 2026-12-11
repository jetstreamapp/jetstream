// @vitest-environment node
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  captureDpopNonce,
  createDpopSigner,
  generateDpopKey,
  getDpopKeyThumbprint,
  importDpopKeyPair,
  setBulkProofScheme,
  signRequestWithDpop,
} from '../dpop';

function decodeProof(proof: string) {
  const [header, payload, signature] = proof.split('.');
  const parse = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());
  return { header: parse(header), payload: parse(payload), signingInput: `${header}.${payload}`, signature };
}

describe('createDpopSigner', () => {
  it('signs a proof for the origin and path of one request that verifies against the public key', async () => {
    const key = await generateDpopKey();
    const signer = createDpopSigner(key);

    const proof = await signer.createProof({
      method: 'get',
      url: 'https://acme.my.salesforce.com/services/data/v66.0/query?q=SELECT+Id+FROM+Account#fragment',
      accessToken: 'access-token',
    });

    const { header, payload, signingInput, signature } = decodeProof(proof);
    expect(header).toEqual({ typ: 'dpop+jwt', alg: 'ES256', jwk: key.publicJwk });
    expect(Object.keys(header.jwk).sort()).toEqual(['crv', 'kty', 'x', 'y']);
    expect(payload).toMatchObject({ htm: 'GET', htu: 'https://acme.my.salesforce.com/services/data/v66.0/query' });
    expect(payload.ath).toBe(createHash('sha256').update('access-token').digest('base64url'));
    expect(Math.abs(payload.iat - Date.now() / 1000)).toBeLessThan(5);

    const { publicKey } = await importDpopKeyPair(key);
    const isValid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      Buffer.from(signature, 'base64url'),
      new TextEncoder().encode(signingInput),
    );
    expect(isValid).toBe(true);
  });

  it('never reuses a proof id and leaves out the token hash when there is no token yet', async () => {
    const signer = createDpopSigner(await generateDpopKey());
    const request = { method: 'POST', url: 'https://login.salesforce.com/services/oauth2/token' };

    const first = decodeProof(await signer.createProof(request)).payload;
    const second = decodeProof(await signer.createProof(request)).payload;

    expect(first.jti).not.toBe(second.jti);
    expect(first).not.toHaveProperty('ath');
    expect(first).not.toHaveProperty('nonce');
  });

  it('sends the latest nonce from a response in every later proof', async () => {
    const signer = createDpopSigner(await generateDpopKey());
    const request = { method: 'GET', url: 'https://acme.my.salesforce.com/services/data' };

    captureDpopNonce(signer, new Response(null, { headers: { 'DPoP-Nonce': 'first-nonce' } }));
    // A response without the header must not clear the nonce
    captureDpopNonce(signer, new Response(null));

    expect(decodeProof(await signer.createProof(request)).payload.nonce).toBe('first-nonce');
  });

  it('reads and writes the nonce through the store it is given', async () => {
    let storedNonce: string | undefined = 'stored-nonce';
    const signer = createDpopSigner(await generateDpopKey(), {
      get: () => storedNonce,
      set: (nonce) => {
        storedNonce = nonce;
      },
    });

    signer.setNonce('next-nonce');

    expect(storedNonce).toBe('next-nonce');
    expect(signer.getNonce()).toBe('next-nonce');
  });
});

describe('getDpopKeyThumbprint', () => {
  it('matches the RFC 7638 thumbprint of the key', async () => {
    const publicJwk = {
      kty: 'EC',
      crv: 'P-256',
      x: 'l8tFrhx-34tV3hRICRDY9zCkDlpBhF42UQUfWVAWBFs',
      y: '9VE4jf_Ok_o64zbTTlcuNJajHmt6v9TDVrU0CdvGRDA',
    };
    const canonical = `{"crv":"P-256","kty":"EC","x":"${publicJwk.x}","y":"${publicJwk.y}"}`;
    const expected = createHash('sha256').update(canonical).digest('base64url');

    // Member order and extra members of the stored key must not change the result
    expect(await getDpopKeyThumbprint({ publicJwk: { y: publicJwk.y, x: publicJwk.x, ext: true, crv: 'P-256', kty: 'EC' } })).toBe(
      expected,
    );
  });
});

describe('signRequestWithDpop', () => {
  const accessToken = 'access-token';

  afterEach(() => {
    setBulkProofScheme('http');
  });

  it('adds the DPoP scheme and proof as headers on a REST request and keeps the caller headers', async () => {
    const signer = createDpopSigner(await generateDpopKey());

    const request = await signRequestWithDpop(
      signer,
      { accessToken, url: 'https://acme.my.salesforce.com/services/data/v66.0/sobjects' },
      { method: 'POST', body: '{}', headers: { Accept: 'application/json' } as Record<string, string> },
    );

    expect(request.headers).toMatchObject({ Accept: 'application/json', Authorization: 'DPoP access-token' });
    expect(decodeProof(request.headers.DPoP).payload).toMatchObject({
      htm: 'POST',
      htu: 'https://acme.my.salesforce.com/services/data/v66.0/sobjects',
    });
    expect(request.body).toBe('{}');
  });

  it.each([
    ['', '<SessionHeader><sessionId>access-token</sessionId></SessionHeader>'],
    ['urn:', '<urn:SessionHeader><urn:sessionId>access-token</urn:sessionId></urn:SessionHeader>'],
  ])('puts the proof in the SOAP envelope next to the session header (prefix "%s")', async (prefix, sessionHeader) => {
    const signer = createDpopSigner(await generateDpopKey());
    const envelope = `<soapenv:Envelope><soapenv:Header>${sessionHeader}<CallOptions/></soapenv:Header><soapenv:Body/></soapenv:Envelope>`;

    const request = await signRequestWithDpop(
      signer,
      { accessToken, url: 'https://acme.my.salesforce.com/services/Soap/m/66.0' },
      { method: 'POST', body: envelope, headers: { SOAPAction: '""' } },
    );

    const proof = new RegExp(
      `${sessionHeader}<${prefix}DpopProofHeader><${prefix}proof>([^<]+)</${prefix}proof></${prefix}DpopProofHeader><CallOptions/>`,
    ).exec(request.body)?.[1];
    expect(decodeProof(proof as string).payload).toMatchObject({ htm: 'POST', htu: 'https://acme.my.salesforce.com/services/Soap/m/66.0' });
    // SOAP authenticates from the envelope alone
    expect(request.headers).toEqual({ SOAPAction: '""' });
  });

  it('signs Bulk API 1.0 requests for the http form of the URL, or for whichever scheme was asked for', async () => {
    const signer = createDpopSigner(await generateDpopKey());
    const url = 'https://acme.my.salesforce.com/services/async/66.0/job';
    const getProofUrl = async (bulkScheme?: 'http' | 'https') =>
      decodeProof(
        (await signRequestWithDpop(signer, { accessToken, url, bulkScheme }, { method: 'POST', headers: {} as Record<string, string> }))
          .headers.DPoP,
      ).payload.htu;

    expect(await getProofUrl()).toBe('http://acme.my.salesforce.com/services/async/66.0/job');
    expect(await getProofUrl('https')).toBe(url);

    setBulkProofScheme('https');
    expect(await getProofUrl()).toBe(url);
  });
});
