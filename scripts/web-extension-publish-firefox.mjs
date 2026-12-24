#!/usr/bin/env node
import 'dotenv/config';
import minimist from 'minimist';
import { createHmac, randomUUID } from 'node:crypto';
import { join } from 'path';
import webExt from 'web-ext';
import { z } from 'zod';
import { chalk, fs } from 'zx';
import { getExistingVersionState, uploadVersionSource } from './lib/amo-version.mjs';
import { assertSourceArchiveIsPublishable } from './lib/web-extension-source-archive.mjs';

const ENV = z
  .object({
    MOZ_JWT_ISSUER: z.string().min(1),
    MOZ_JWT_SECRET: z.string().min(1),
  })
  .parse({
    MOZ_JWT_ISSUER: process.env.MOZ_JWT_ISSUER,
    MOZ_JWT_SECRET: process.env.MOZ_JWT_SECRET,
  });

const argv = minimist(process.argv.slice(2), {
  boolean: ['help'],
  string: ['channel'],
  default: {
    channel: 'listed',
    help: false,
  },
  alias: {
    h: 'help',
    c: 'channel',
  },
});

if (argv.help) {
  console.log(`
    Usage: web-extension-publish-firefox [options]

    Submits the already-built web extension to Mozilla Add-ons (AMO) for signing
    and (for the "listed" channel) review/publication.

    Build the extension and create the zips first:
      pnpm build:web-extension
      pnpm build:web-extension:zip

    Then publish:
      node scripts/web-extension-publish-firefox.mjs --channel listed

    Options:
      -c, --channel <channel>  AMO channel: "listed" (public store) or "unlisted"
                               (self-hosted signing only). Default: listed
      -h, --help               display help for command

    If AMO already has the built version, only a missing source archive is
    uploaded, so a failed release publish can be re-run safely.

    Required environment variables:
      MOZ_JWT_ISSUER   API key (JWT issuer) from addons.mozilla.org
      MOZ_JWT_SECRET   API secret (JWT secret) from addons.mozilla.org
  `);
  process.exit(0);
}

const channel = argv.channel;
if (channel !== 'listed' && channel !== 'unlisted') {
  console.error(chalk.red(`Invalid --channel "${channel}". Must be "listed" or "unlisted".`));
  process.exit(1);
}

const SOURCE_DIR = join(process.cwd(), 'dist/apps/jetstream-web-extension');
const ARTIFACTS_DIR = join(process.cwd(), 'dist/web-extension-build');
// Source archive produced by scripts/web-extension-zip.mjs. AMO requires the
// human-readable source because our build output is bundled/minified by Vite.
const SOURCE_ZIP = join(ARTIFACTS_DIR, 'web-extension-source.zip');
const AMO_BASE_URL = 'https://addons.mozilla.org/api/v5/';

if (!fs.existsSync(SOURCE_DIR)) {
  console.error(chalk.red('Built extension not found.'), SOURCE_DIR);
  console.error(chalk.yellow('Run `pnpm build:web-extension` first.'));
  process.exit(1);
}

if (!fs.existsSync(SOURCE_ZIP)) {
  console.error(chalk.red('Source archive not found.'), SOURCE_ZIP);
  console.error(chalk.yellow('Run `pnpm build:web-extension:zip` first.'));
  process.exit(1);
}

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

// https://mozilla.github.io/addons-server/topics/api/auth.html
function createAmoAuthHeader() {
  const issuedAt = Math.floor(Date.now() / 1000);
  const unsignedToken = `${base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${base64url(
    JSON.stringify({ iss: ENV.MOZ_JWT_ISSUER, jti: randomUUID(), iat: issuedAt, exp: issuedAt + 5 * 60 }),
  )}`;
  const signature = createHmac('sha256', ENV.MOZ_JWT_SECRET).update(unsignedToken).digest('base64url');
  return `JWT ${unsignedToken}.${signature}`;
}

// A `v` prefix makes AMO look the version up by its version string rather than its id.
function getAmoVersionUrl(addonId, version) {
  return new URL(`addons/addon/${encodeURIComponent(addonId)}/versions/v${encodeURIComponent(version)}/`, AMO_BASE_URL);
}

/**
 * AMO refuses a version number it has ever had, so a re-run after a successful submission would otherwise fail.
 * Authenticated as the add-on's author, so versions still awaiting review are visible too.
 * @returns {Promise<'not-submitted' | 'missing-source' | 'complete'>}
 */
async function getAmoVersionState(addonId, version) {
  const response = await fetch(getAmoVersionUrl(addonId, version), { headers: { Authorization: createAmoAuthHeader() } });
  if (response.status === 404) {
    return 'not-submitted';
  }
  if (!response.ok) {
    throw new Error(`Failed to check AMO for version ${version}: ${response.status} ${await response.text()}`);
  }
  return getExistingVersionState(await response.json(), version);
}

async function main() {
  const manifest = await fs.readJson(join(SOURCE_DIR, 'manifest.json'));
  const addonId = manifest.browser_specific_settings?.gecko?.id;
  if (!addonId) {
    console.error(chalk.red('Built manifest has no browser_specific_settings.gecko.id'));
    process.exit(1);
  }

  const amoVersionState = await getAmoVersionState(addonId, manifest.version);
  if (amoVersionState === 'complete') {
    console.log(chalk.green(`AMO already has version ${manifest.version}, nothing to submit.`));
    return;
  }

  // The source archive is uploaded to Mozilla as-is, so check it holds tracked source files and nothing else
  try {
    await assertSourceArchiveIsPublishable(process.cwd(), SOURCE_ZIP);
  } catch (ex) {
    console.error(chalk.red(ex.message));
    process.exit(1);
  }

  if (amoVersionState === 'missing-source') {
    console.log(chalk.yellow(`AMO already has version ${manifest.version} but not its source archive, uploading the source...`));
    await uploadVersionSource(getAmoVersionUrl(addonId, manifest.version), SOURCE_ZIP, createAmoAuthHeader());
    console.log(chalk.green('✅ Source archive uploaded to AMO.'));
    return;
  }

  console.log(chalk.green(`Signing and submitting Firefox extension to AMO (channel: ${channel})...`));

  const result = await webExt.cmd.sign(
    {
      amoBaseUrl: AMO_BASE_URL,
      apiKey: ENV.MOZ_JWT_ISSUER,
      apiSecret: ENV.MOZ_JWT_SECRET,
      sourceDir: SOURCE_DIR,
      artifactsDir: ARTIFACTS_DIR,
      channel,
      uploadSourceCode: SOURCE_ZIP,
      // Listed versions can wait in review for days, so finish once the version and source are submitted.
      // Unlisted versions are signed automatically and the signed file is the point of the run, so wait for it.
      approvalTimeout: channel === 'listed' ? 0 : undefined,
    },
    {
      // Resolve the promise instead of calling process.exit so we control the flow.
      shouldExitProgram: false,
    },
  );

  if (!result || result.success === false) {
    console.error(chalk.red('Failed to sign/submit the Firefox extension.'));
    process.exit(1);
  }

  console.log(chalk.green('✅ Submitted to AMO.'));
  if (Array.isArray(result.downloadedFiles) && result.downloadedFiles.length > 0) {
    console.log(chalk.blue('Signed artifacts:'), result.downloadedFiles);
  }
}

main().catch((error) => {
  console.error(chalk.red(error instanceof Error ? error.message : error));
  process.exit(1);
});
