#!/usr/bin/env node
/**
 * Fails and deletes a Playwright report directory if it contains the value of a secret.
 *
 * Usage: node scripts/check-report-secrets.mjs <report-dir> <ENV_VAR_NAME...>
 *
 * Reports are zips that hold more zips (traces), so archives are searched recursively. Only the names
 * of matching variables and files are printed, never the values.
 */
import JSZip from 'jszip';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

const [reportDir, ...variableNames] = process.argv.slice(2);

if (!reportDir || variableNames.length === 0) {
  console.error('Usage: check-report-secrets.mjs <report-dir> <ENV_VAR_NAME...>');
  process.exit(2);
}

if (!existsSync(reportDir)) {
  console.log(`No report at ${reportDir}, nothing to check.`);
  process.exit(0);
}

// A secret can be stored as typed, JSON-escaped (report data) or form-encoded (request bodies).
const secrets = variableNames
  .filter((name) => process.env[name])
  .map((name) => {
    const value = process.env[name];
    const encodings = [
      value,
      JSON.stringify(value).slice(1, -1),
      encodeURIComponent(value),
      new URLSearchParams({ value }).toString().slice('value='.length),
    ];
    return { name, needles: [...new Set(encodings)].map((encoding) => Buffer.from(encoding)) };
  });

async function findSecrets(path, contents) {
  const matches = secrets.filter(({ needles }) => needles.some((needle) => contents.includes(needle))).map(({ name }) => ({ name, path }));

  const isZip = contents.subarray(0, 4).equals(Buffer.from('PK\x03\x04'));
  if (isZip) {
    const archive = await JSZip.loadAsync(contents);
    for (const entry of Object.values(archive.files).filter(({ dir }) => !dir)) {
      matches.push(...(await findSecrets(`${path} > ${entry.name}`, await entry.async('nodebuffer'))));
    }
  }
  return matches;
}

/** Any error while reading the report also counts as a failure, so an unchecked report is never uploaded. */
async function checkReport() {
  const entries = await readdir(reportDir, { recursive: true, withFileTypes: true });
  const matches = [];
  for (const entry of entries.filter((candidate) => candidate.isFile())) {
    const path = join(entry.parentPath, entry.name);
    matches.push(...(await findSecrets(path, await readFile(path))));
  }
  return matches;
}

try {
  const matches = await checkReport();
  if (matches.length === 0) {
    console.log(`No secrets found in ${reportDir}.`);
    process.exit(0);
  }
  matches.forEach(({ name, path }) => console.error(`::error::${name} found in ${path}`));
} catch (ex) {
  console.error(`::error::Could not check ${reportDir}: ${ex instanceof Error ? ex.message : 'unknown error'}`);
}

await rm(reportDir, { recursive: true, force: true });
console.error(`Deleted ${reportDir} so it is not uploaded.`);
process.exit(1);
