#!/usr/bin/env node
import 'dotenv/config';
import { createSign } from 'node:crypto';
import { parseArgs } from 'node:util';
import { join } from 'path';
import { z } from 'zod';
import { chalk, fs, question } from 'zx'; // https://github.com/google/zx
import { waitForUpload } from './lib/chrome-web-store-upload.mjs';

// Authenticates with a Google Cloud service account (added to the item in the
// Chrome Web Store Developer Dashboard) against the Chrome Web Store v2 API.
// https://developer.chrome.com/docs/webstore/using-api
const ENV = z
  .object({
    SERVICE_ACCOUNT_KEY: z.string().min(1),
    EXTENSION_ID: z.string().min(1),
    PUBLISHER_ID: z.string().min(1),
  })
  .parse({
    SERVICE_ACCOUNT_KEY: process.env.GOOGLE_WEB_EXT_SERVICE_ACCOUNT_KEY,
    EXTENSION_ID: process.env.WEB_EXTENSION_ID_CHROME,
    PUBLISHER_ID: process.env.GOOGLE_WEB_EXT_PUBLISHER_ID,
  });

// Only the fields we need from the service account JSON key file. The key is
// passed as a single secret containing the whole JSON document.
const serviceAccount = z
  .object({
    client_email: z.string().min(1),
    private_key: z.string().min(1),
    token_uri: z.string().min(1).default('https://oauth2.googleapis.com/token'),
  })
  .parse(
    (() => {
      try {
        return JSON.parse(ENV.SERVICE_ACCOUNT_KEY);
      } catch {
        console.error(chalk.red('GOOGLE_WEB_EXT_SERVICE_ACCOUNT_KEY is not valid JSON'));
        process.exit(1);
      }
    })(),
  );

const CHROME_WEB_STORE_SCOPE = 'https://www.googleapis.com/auth/chromewebstore';
const ITEM_NAME = `publishers/${ENV.PUBLISHER_ID}/items/${ENV.EXTENSION_ID}`;

const { values: argv } = parseArgs({
  options: {
    upload: { type: 'boolean', short: 'u', default: false },
    publish: { type: 'boolean', short: 'p', default: false },
    'check-status': { type: 'boolean', short: 's', default: false },
    'accept-all': { type: 'boolean', default: false },
    filepath: { type: 'string', short: 'f' },
    version: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (argv.help) {
  console.log(`
    Usage: web-extension-publish [options]

    To check extension status:
    node scripts/web-extension-publish.mjs --check-status

    To upload an extension:
    node scripts/web-extension-publish.mjs --upload -f dist/jetstream-web-extension-v.0.0.1.zip

    To upload and publish an extension:
    node scripts/web-extension-publish.mjs --upload --publish -f dist/jetstream-web-extension-v.0.0.1.zip

    To upload and publish a release, skipping it if the store already has that version (safe to re-run):
    node scripts/web-extension-publish.mjs --upload --publish -f dist/jetstream-web-extension-v.0.0.1.zip --version 0.0.1

    To publish a previously uploaded extension:
    node scripts/web-extension-publish.mjs --publish

    Options:
      -u, --upload            Upload extension to the web store (default=false)
      -p, --publish           Publish extension to the web store (default=false)
      -f, --filepath <path>    Path to the extension zip file (required if --upload is set, otherwise not allowed)
          --version <version>  Version in the zip's manifest. Before uploading, checks the store: exits successfully
                               without uploading if the store already has this version, and fails with an explanation
                               if an earlier submission is still in review
      -s, --check-status      Get the status of the extension, if set no other operation will be performed
          --accept-all        Say yes to all prompts (default=false)
      -h, --help              display help for command

    Required Environment variables:
      GOOGLE_WEB_EXT_SERVICE_ACCOUNT_KEY  Full JSON key for a service account with access to the item
      WEB_EXTENSION_ID_CHROME             The item (extension) ID
      GOOGLE_WEB_EXT_PUBLISHER_ID         The Chrome Web Store publisher ID (Publisher > Settings)
  `);
  process.exit(0);
}

const acceptAll = argv['accept-all'];

if (!argv.upload && !argv.publish && !argv['check-status']) {
  console.error(chalk.red('At least one of --check-status, --upload or --publish must be set'));
  process.exit(1);
}

if (argv.upload && !argv.filepath) {
  console.error(chalk.red('--filepath is required when --upload is set'));
  process.exit(1);
}

if (argv.version && !argv.upload) {
  console.error(chalk.red('--version is only allowed when --upload is set'));
  process.exit(1);
}

if (!argv.upload && argv.filepath) {
  console.error(chalk.red('--filepath is not allowed when --upload is not set'));
  process.exit(1);
}

const statusSchema = z.object({
  'check-status': z.literal(true),
  upload: z.literal(false),
  publish: z.literal(false),
  filepath: z.string().nullish(),
  version: z.string().nullish(),
});

const actionSchema = z.object({
  'check-status': z.literal(false),
  upload: z.boolean(),
  publish: z.boolean(),
  filepath: z.string().nullish(),
  version: z.string().nullish(),
});

const typedArgs = z
  .discriminatedUnion('check-status', [statusSchema, actionSchema])
  .transform((val) => ({
    checkStatus: val['check-status'],
    upload: val.upload,
    publish: val.publish,
    filepath: val.upload ? val.filepath : null,
    version: val.version || null,
  }))
  .parse(argv);

const itemRevisionStatusSchema = z
  .object({
    state: z.string().nullish(),
    distributionChannels: z.array(z.object({ crxVersion: z.string().nullish() })).nullish(),
  })
  .nullish();

// https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/fetchStatus
const itemStatusSchema = z.object({
  publishedItemRevisionStatus: itemRevisionStatusSchema,
  submittedItemRevisionStatus: itemRevisionStatusSchema,
  lastAsyncUploadState: z.string().nullish(),
});

/**
 * @param {z.infer<typeof itemRevisionStatusSchema>} revisionStatus
 */
function hasVersion(revisionStatus, version) {
  return (revisionStatus?.distributionChannels ?? []).some(({ crxVersion }) => crxVersion === version);
}

/**
 * Decides whether a release upload should go ahead, so the publish step can be re-run safely.
 * The store refuses any upload while a submission is in review, and refuses a version it already has.
 * @param {z.infer<typeof itemStatusSchema>} status
 * @returns {'upload' | 'already-uploaded'}
 */
function getUploadDecision({ publishedItemRevisionStatus, submittedItemRevisionStatus }, version) {
  if (hasVersion(publishedItemRevisionStatus, version)) {
    return 'already-uploaded';
  }
  if (hasVersion(submittedItemRevisionStatus, version)) {
    // A rejected or cancelled submission still lists the version, but it will never go live on its own.
    const submittedState = submittedItemRevisionStatus?.state;
    if (submittedState === 'REJECTED' || submittedState === 'CANCELLED') {
      throw new Error(
        `The Chrome Web Store submission for ${version} is ${submittedState}, so it will not be published. ` +
          'Resolve it in the developer dashboard (resubmit, or release a new version) instead of re-running this publish.',
      );
    }
    return 'already-uploaded';
  }
  if (submittedItemRevisionStatus?.state === 'PENDING_REVIEW') {
    const pendingVersions = (submittedItemRevisionStatus.distributionChannels ?? []).map(({ crxVersion }) => crxVersion).join(', ');
    throw new Error(
      `An earlier submission (${pendingVersions || 'unknown version'}) is still in review, so the Chrome Web Store will not accept ${version}. ` +
        'Re-run this publish once that review finishes, or cancel the pending submission in the developer dashboard.',
    );
  }
  return 'upload';
}

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

// https://developer.chrome.com/docs/webstore/api
class GoogleClient {
  /**
   * @type {string | null}
   */
  accessToken = null;

  async parseApiError(response, fallbackMessage) {
    const bodyText = await response.text();

    try {
      const parsedBody = JSON.parse(bodyText);
      console.error(parsedBody);
    } catch {
      console.error(bodyText);
    }

    throw new Error(fallbackMessage);
  }

  /**
   * Mints a short-lived access token using the service account's signed JWT.
   * https://developers.google.com/identity/protocols/oauth2/service-account#httprest
   */
  async getAccessToken() {
    console.log('Getting access token...');

    const issuedAt = Math.floor(Date.now() / 1000);
    const claims = {
      iss: serviceAccount.client_email,
      scope: CHROME_WEB_STORE_SCOPE,
      aud: serviceAccount.token_uri,
      iat: issuedAt,
      exp: issuedAt + 3600,
    };

    const unsignedToken = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(JSON.stringify(claims))}`;
    const signature = createSign('RSA-SHA256').update(unsignedToken).end().sign(serviceAccount.private_key).toString('base64url');
    const assertion = `${unsignedToken}.${signature}`;

    const response = await fetch(serviceAccount.token_uri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });

    if (!response.ok) {
      await this.parseApiError(response, 'Failed to get access token');
    }

    const body = await response.json();
    this.accessToken = body.access_token;
  }

  /**
   * @returns {Promise<z.infer<typeof itemStatusSchema>>}
   */
  async fetchStatus() {
    if (!this.accessToken) {
      await this.getAccessToken();
    }

    console.log('Checking status...');

    // https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/fetchStatus
    const response = await fetch(`https://chromewebstore.googleapis.com/v2/${ITEM_NAME}:fetchStatus`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
      },
    });

    if (!response.ok) {
      await this.parseApiError(response, 'Failed to get extension status');
    }

    const body = await response.json();
    console.log(JSON.stringify(body, null, 2));
    return itemStatusSchema.parse(body);
  }

  async uploadExtension(filePath, expectedVersion) {
    if (!this.accessToken) {
      await this.getAccessToken();
    }

    console.log('Uploading...');

    // https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/upload
    const response = await fetch(`https://chromewebstore.googleapis.com/upload/v2/${ITEM_NAME}:upload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
      },
      body: fs.readFileSync(filePath),
    });

    if (!response.ok) {
      await this.parseApiError(response, 'Failed to upload extension');
    }

    const body = await response.json();
    console.log(body);

    await waitForUpload(body, {
      expectedVersion,
      fetchUploadState: async () => (await this.fetchStatus()).lastAsyncUploadState,
    });
  }

  async publishExtension() {
    if (!this.accessToken) {
      await this.getAccessToken();
    }

    console.log('Publishing...');

    // https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/publish
    const response = await fetch(`https://chromewebstore.googleapis.com/v2/${ITEM_NAME}:publish`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        skipReview: false,
        blockOnWarnings: false,
      }),
    });

    if (!response.ok) {
      await this.parseApiError(response, 'Failed to publish extension');
    }

    const body = await response.json();
    console.log(body);
  }
}

async function main() {
  const { checkStatus, publish, upload, filepath, version } = typedArgs;

  const client = new GoogleClient();

  if (checkStatus) {
    await client.fetchStatus();
    process.exit(0);
  }

  if (upload && version) {
    const decision = getUploadDecision(await client.fetchStatus(), version);
    if (decision === 'already-uploaded') {
      console.log(chalk.green(`The Chrome Web Store already has version ${version}, nothing to upload.`));
      process.exit(0);
    }
  }

  if (upload) {
    const zipFilePath = join(process.cwd(), `${filepath}`);

    if (!fs.existsSync(zipFilePath)) {
      console.error(chalk.red('Zipped extension not found'), zipFilePath);
      process.exit(1);
    }

    console.log('Extension path:', zipFilePath);
    const shouldContinue = acceptAll
      ? true
      : await question('Are you sure you want to upload the extension? (y/n) ').then((response) =>
          response.trim().toLowerCase().startsWith('y'),
        );

    if (!shouldContinue) {
      console.log('Aborting');
      process.exit(0);
    }

    await client.uploadExtension(filepath, version);
  }

  if (publish) {
    console.log(chalk.green(`Publishing extension...`));

    const shouldContinue = acceptAll
      ? true
      : await question('Are you sure you want to publish the extension? (y/n) ').then((response) =>
          response.trim().toLowerCase().startsWith('y'),
        );

    if (!shouldContinue) {
      console.log('Aborting');
      process.exit(0);
    }

    await client.publishExtension();
  }
}

main().catch((error) => {
  console.error(chalk.red(error instanceof Error ? error.message : error));
  process.exit(1);
});
