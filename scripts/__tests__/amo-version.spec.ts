import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getExistingVersionState, uploadVersionSource } from '../lib/amo-version.mjs';

describe('getExistingVersionState', () => {
  const source = 'https://addons.mozilla.org/downloads/source/1';

  it('has nothing left to do when the source is attached', () => {
    expect(getExistingVersionState({ file: { status: 'unreviewed' }, source }, '1.2.3')).toBe('complete');
  });

  it('reports a version whose source upload never completed', () => {
    expect(getExistingVersionState({ file: { status: 'unreviewed' }, source: null, is_source_editable: true }, '1.2.3')).toBe(
      'missing-source',
    );
  });

  it('asks for a manual upload when AMO no longer accepts the source', () => {
    expect(() => getExistingVersionState({ source: null, is_source_editable: false }, '1.2.3')).toThrow(/developer hub/);
  });

  it.each([{ is_disabled: true }, { file: { status: 'disabled' } }])('rejects a version that will never go live: %o', (state) => {
    expect(() => getExistingVersionState({ ...state, source }, '1.2.3')).toThrow(/rejected or disabled/);
  });
});

describe('uploadVersionSource', () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'amo-source-'));
  const sourceZip = path.join(tempDir, 'web-extension-source.zip');
  writeFileSync(sourceZip, 'zip-contents');

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('patches the version with the archive and fails when AMO refuses it', async () => {
    const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const versionUrl = new URL('https://amo.invalid/versions/v1.2.3/');

    await uploadVersionSource(versionUrl, sourceZip, 'JWT token');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(versionUrl);
    expect(init).toMatchObject({ method: 'PATCH', headers: { Authorization: 'JWT token' } });
    const uploaded = (init.body as FormData).get('source') as File;
    expect(uploaded.name).toBe('web-extension-source.zip');
    await expect(uploaded.text()).resolves.toBe('zip-contents');

    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 503 }));
    await expect(uploadVersionSource(versionUrl, sourceZip, 'JWT token')).rejects.toThrow('503 nope');
  });
});
