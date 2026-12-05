#!/usr/bin/env node
import 'dotenv/config';
import minimist from 'minimist';
import { createHmac, randomUUID } from 'node:crypto';
import { join } from 'path';
import webExt from 'web-ext';
import { z } from 'zod';
import { chalk, fs } from 'zx';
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

    If AMO already has the built version, nothing is submitted and the script
    exits successfully, so a failed release publish can be re-run safely.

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
    JSON.stringify({ iss: ENV.MOZ_JWT_ISSUER, jti: randomUUID(), iat: issuedAt, exp: issuedAt + 60 }),
  )}`;
  const signature = createHmac('sha256', ENV.MOZ_JWT_SECRET).update(unsignedToken).digest('base64url');
  return `JWT ${unsignedToken}.${signature}`;
}

// https://mozilla.github.io/addons-server/topics/api/addons.html#version-detail
const amoVersionSchema = z.object({
  is_disabled: z.boolean().nullish(),
  file: z.object({ status: z.string().nullish() }).nullish(),
});

/**
 * AMO refuses a version number it has ever had, so a re-run after a successful submission would otherwise fail.
 * Authenticated as the add-on's author, so versions still awaiting review are visible too.
 * A `v` prefix makes AMO look the version up by its version string rather than its id.
 * @returns {Promise<boolean>} true if AMO already has the version (approved or awaiting review)
 */
async function isVersionOnAmo(addonId, version) {
  const url = new URL(`addons/addon/${encodeURIComponent(addonId)}/versions/v${encodeURIComponent(version)}/`, AMO_BASE_URL);
  const response = await fetch(url, { headers: { Authorization: createAmoAuthHeader() } });
  if (response.status === 404) {
    return false;
  }
  if (!response.ok) {
    throw new Error(`Failed to check AMO for version ${version}: ${response.status} ${await response.text()}`);
  }

  // A rejected or disabled version still exists, but it will never go live and its number can't be submitted again.
  const { is_disabled, file } = amoVersionSchema.parse(await response.json());
  if (is_disabled || file?.status === 'disabled') {
    throw new Error(
      `AMO has version ${version}, but it was rejected or disabled, so it will not be published. ` +
        'AMO never accepts the same version number twice: release a new version instead of re-running this publish.',
    );
  }
  return true;
}

async function main() {
  const manifest = await fs.readJson(join(SOURCE_DIR, 'manifest.json'));
  const addonId = manifest.browser_specific_settings?.gecko?.id;
  if (!addonId) {
    console.error(chalk.red('Built manifest has no browser_specific_settings.gecko.id'));
    process.exit(1);
  }

  if (await isVersionOnAmo(addonId, manifest.version)) {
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
