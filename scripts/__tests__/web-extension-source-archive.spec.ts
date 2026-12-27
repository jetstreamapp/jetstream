import { ZipArchive } from 'archiver';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertSourceArchiveIsPublishable, readZipEntryNames } from '../lib/web-extension-source-archive.mjs';

const sourceDir = mkdtempSync(path.join(tmpdir(), 'extension-source-'));
const archivePath = path.join(sourceDir, 'source.zip');

beforeAll(() => {
  mkdirSync(path.join(sourceDir, 'src'));
  writeFileSync(path.join(sourceDir, 'package.json'), '{}');
  writeFileSync(path.join(sourceDir, 'src/héllo.ts'), 'export {};');
  execFileSync('git', ['init', '--quiet'], { cwd: sourceDir });
  execFileSync('git', ['add', 'package.json', 'src'], { cwd: sourceDir });
});

afterAll(() => rmSync(sourceDir, { recursive: true, force: true }));

async function buildArchive(entryNames: string[]) {
  const archive = new ZipArchive({ zlib: { level: 9 } });
  entryNames.forEach((name) => archive.append('contents', { name }));
  archive.finalize();
  return buffer(archive);
}

/** The archiver tidies names itself, so other names are written over a placeholder of the same length. */
function renameEntry(archive: Buffer, from: string, to: string) {
  return Buffer.from(archive.toString('latin1').replaceAll(from, to), 'latin1');
}

async function check(archive: Buffer) {
  writeFileSync(archivePath, archive);
  await assertSourceArchiveIsPublishable(sourceDir, archivePath);
}

describe('assertSourceArchiveIsPublishable', () => {
  it('accepts an archive holding tracked files', async () => {
    await expect(check(await buildArchive(['package.json', 'src/héllo.ts']))).resolves.toBeUndefined();
  });

  it('rejects a file that is not tracked', async () => {
    await expect(check(await buildArchive(['package.json', 'notes.txt']))).rejects.toThrow(/not tracked source files[^]*notes\.txt/);
  });

  it('rejects a repeated file', async () => {
    await expect(check(await buildArchive(['package.json', 'package.json']))).rejects.toThrow(/more than once/);
  });

  it.each(['../package.json', './/package.json', '..\\package.json'])(
    'rejects %s even when a tracked file resolves to the same path',
    async (name) => {
      const placeholder = 'x'.repeat(name.length);
      const archive = renameEntry(await buildArchive([placeholder, 'package.json']), placeholder, name);
      await expect(check(archive)).rejects.toThrow(/not tracked source files/);
    },
  );
});

describe('readZipEntryNames', () => {
  it('lists every entry as stored', async () => {
    expect(readZipEntryNames(await buildArchive(['a', 'a', 'b/']))).toEqual(['a', 'a', 'b/']);
  });

  it('refuses a listing it cannot read completely', async () => {
    const archive = await buildArchive(['a', 'b']);
    expect(() => readZipEntryNames(Buffer.concat([archive, Buffer.from('trailing')]))).toThrow(/plain zip/);

    archive.writeUInt16LE(1, archive.length - 12);
    expect(() => readZipEntryNames(archive)).toThrow(/malformed/);
  });
});
