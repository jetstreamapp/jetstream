/**
 * What goes into the web extension's source archive, the human-readable source that addons.mozilla.org
 * requires next to the minified build. Shared by the script that builds the archive and the one that
 * uploads it, so the upload can refuse an archive that holds anything else.
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { $ } from 'zx';
import { sanitizeLine } from './untrusted-text.mjs';

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const END_OF_CENTRAL_DIRECTORY_SIZE = 22;
const CENTRAL_DIRECTORY_ENTRY = 0x02014b50;
const CENTRAL_DIRECTORY_ENTRY_SIZE = 46;

/**
 * Files a source archive must never contain. Checked even though only tracked files are archived, so a
 * key or log that is ever committed by mistake fails the build instead of being uploaded.
 */
const FORBIDDEN_SOURCE_ARCHIVE_PATTERNS = [
  /\.(p8|p12|pfx|pem|key|provisionprofile|log)$/i,
  /(^|\/)\.env/,
  /(^|\/)(build-resources|logs|certificates|playwright-report|test-results)\//,
];

function findForbiddenFiles(filePaths) {
  return filePaths.filter((filePath) => FORBIDDEN_SOURCE_ARCHIVE_PATTERNS.some((pattern) => pattern.test(filePath)));
}

/**
 * The files that make up the extension's source: tracked files only, read from the working tree so a
 * version bump that has not been committed yet is included. Walking the directory instead would also
 * pick up anything gitignored, such as signing keys, logs and test reports. Dot paths are left out,
 * matching what the archive has always held.
 */
export async function listSourceArchiveFiles(sourceDir) {
  const { stdout } = await $({ cwd: sourceDir, quiet: true })`git ls-files -z --cached`;
  const sourceFiles = stdout
    .split('\0')
    .filter(Boolean)
    .filter((filePath) => {
      const isDotPath = filePath.split('/').some((segment) => segment.startsWith('.'));
      // A tracked file that was deleted in the working tree is still listed by git
      return !isDotPath && existsSync(join(sourceDir, filePath));
    });

  const forbiddenFiles = findForbiddenFiles(sourceFiles);
  if (forbiddenFiles.length > 0) {
    throw new Error(`Refusing to build the source archive, these files must not be published:\n${forbiddenFiles.join('\n')}`);
  }
  return sourceFiles;
}

/**
 * The name of every entry in a zip exactly as it is stored, repeated names included. Zip libraries key
 * entries by their resolved name, which hides both a repeated entry and a path such as `../file`.
 *
 * Reads the plain format the zip script produces and throws on anything it does not fully understand
 * (zip64, a trailing comment, or gaps in the directory).
 */
export function readZipEntryNames(archive) {
  const endOffset = archive.length - END_OF_CENTRAL_DIRECTORY_SIZE;
  if (endOffset < 0 || archive.readUInt32LE(endOffset) !== END_OF_CENTRAL_DIRECTORY) {
    throw new Error('The archive is not a plain zip file.');
  }
  const entryCount = archive.readUInt16LE(endOffset + 10);
  const entryNames = [];
  let offset = archive.readUInt32LE(endOffset + 16);

  while (offset + CENTRAL_DIRECTORY_ENTRY_SIZE <= endOffset && archive.readUInt32LE(offset) === CENTRAL_DIRECTORY_ENTRY) {
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const nameOffset = offset + CENTRAL_DIRECTORY_ENTRY_SIZE;
    entryNames.push(archive.toString('utf8', nameOffset, nameOffset + nameLength));
    offset = nameOffset + nameLength + extraLength + commentLength;
  }

  if (offset !== endOffset || entryNames.length !== entryCount) {
    throw new Error('The archive has a malformed or unsupported file listing.');
  }
  return entryNames;
}

/**
 * Throws unless the entries of an existing source archive are files `listSourceArchiveFiles` would
 * include, each present once, so an archive built some other way (or by an older version of the zip
 * script) is never uploaded. The zip script adds files only, so a directory entry is refused as well.
 */
export async function assertSourceArchiveIsPublishable(sourceDir, archivePath) {
  const allowedFiles = new Set(await listSourceArchiveFiles(sourceDir));
  const entryNames = readZipEntryNames(await readFile(archivePath));

  // Names are compared as stored: the archive is uploaded as-is, so what a path resolves to is irrelevant
  const unexpectedEntries = entryNames.filter((entryName) => !allowedFiles.has(entryName));
  if (unexpectedEntries.length > 0) {
    throw new Error(describeRefusedEntries(archivePath, 'contains entries that are not tracked source files', unexpectedEntries));
  }

  const repeatedEntries = entryNames.filter((entryName, index) => entryNames.indexOf(entryName) !== index);
  if (repeatedEntries.length > 0) {
    throw new Error(describeRefusedEntries(archivePath, 'contains the same file more than once', repeatedEntries));
  }
}

function describeRefusedEntries(archivePath, problem, entryNames) {
  const preview = entryNames.slice(0, 20).map(sanitizeLine).join('\n');
  const remainder = entryNames.length > 20 ? `\n...and ${entryNames.length - 20} more` : '';
  return `${archivePath} ${problem}. Rebuild it with \`pnpm build:web-extension:zip\`.\n${preview}${remainder}`;
}
