import { SFDC_DEFAULT_API_VERSION } from '@jetstream/shared/constants';
import type { Maybe } from '@jetstream/types';
import { app } from 'electron';
import { z } from 'zod';

const logLevelSchema = z.enum(['debug', 'info', 'warn', 'error']);

const args = process.argv.slice(1); // Slice off Electron path in dev, or binary path in prod
for (const arg of args) {
  if (arg.startsWith('--log-level=')) {
    const results = logLevelSchema.safeParse(arg.split('=')[1]);
    if (results.success) {
      process.env.LOG_LEVEL = results.data;
    }
  }
}

// Passed by the desktop E2E harness (apps/jetstream-desktop-e2e/src/utils/electron-launch.utils.ts).
// It suppresses local-dev conveniences that get in the way of driving the app programmatically.
const isAutomatedTesting = args.includes('--automated-testing');

// Passed by the packaged-build verification in electron-builder.config.js: boot, prove the
// renderer fully loads, then exit with a pass/fail code. See config/smoke-test.ts.
const isSmokeTest = args.includes('--smoke-test');

const ENV_INTERNAL_DEV = {
  ENVIRONMENT: 'development',
  CLIENT_URL: 'http://localhost:4201',
  SERVER_URL: 'http://localhost:3333',
  SFDC_API_VERSION: SFDC_DEFAULT_API_VERSION,
  DESKTOP_SFDC_CALLBACK_URL: 'jetstream://addOrg/oauth/sfdc/callback',
  DESKTOP_SFDC_CLIENT_ID: '3MVG94YrNIs0WS4d2PK0lDfKIz_loKEkofpaTrvi7_3g_tLRZSQ9_XNQpSmtNVMs7hnO77x3RqRGaxy86vnK_',
  /**
   * Public consumer key of the "Jetstream Desktop Application" external client app (desktop is a public client, there
   * is no secret). Must be filled in before release; while empty, connecting with the external client app is not offered.
   */
  DESKTOP_SFDC_ECA_CLIENT_ID: '',
};

const ENV_INTERNAL_PROD = {
  ENVIRONMENT: 'production',
  CLIENT_URL: 'app://jetstream/client/index.html',
  SERVER_URL: 'https://getjetstream.app',
  SFDC_API_VERSION: ENV_INTERNAL_DEV.SFDC_API_VERSION,
  DESKTOP_SFDC_CALLBACK_URL: ENV_INTERNAL_DEV.DESKTOP_SFDC_CALLBACK_URL,
  DESKTOP_SFDC_CLIENT_ID: ENV_INTERNAL_DEV.DESKTOP_SFDC_CLIENT_ID,
  DESKTOP_SFDC_ECA_CLIENT_ID: ENV_INTERNAL_DEV.DESKTOP_SFDC_ECA_CLIENT_ID,
};

const environment = app.isPackaged ? ENV_INTERNAL_PROD : ENV_INTERNAL_DEV;

function ensureBoolean(value: Maybe<string | boolean>): boolean {
  if (typeof value === 'boolean') {
    return value;
  } else if (typeof value === 'string') {
    return value.toLowerCase().startsWith('t');
  }
  return false;
}

const booleanSchema = z.union([z.string(), z.boolean()]).optional().transform(ensureBoolean);

const envSchema = z.object({
  LOG_LEVEL: logLevelSchema.optional().transform((value) => {
    if (value) {
      return value;
    }
    return environment.ENVIRONMENT === 'development' ? 'debug' : 'info';
  }),
  CI: booleanSchema,
  AUTOMATED_TESTING: booleanSchema,
  SMOKE_TEST: booleanSchema,
  ENVIRONMENT: z
    .enum(['development', 'production'])
    .optional()
    .transform((value) => value ?? 'production'),
  CLIENT_URL: z.string(),
  SERVER_URL: z.url(),
  // TODO: allow updating this in the app
  SFDC_API_VERSION: z.string().regex(/^[0-9]{2,4}\.[0-9]$/),
  DESKTOP_SFDC_CLIENT_ID: z.string().min(1),
  /** Empty when the external client app is not configured */
  DESKTOP_SFDC_ECA_CLIENT_ID: z.string().optional(),
  DESKTOP_SFDC_CALLBACK_URL: z.url(),
});

const parseResults = envSchema.safeParse({
  ...environment,
  LOG_LEVEL: process.env.LOG_LEVEL,
  AUTOMATED_TESTING: isAutomatedTesting,
  SMOKE_TEST: isSmokeTest,
});

if (!parseResults.success) {
  console.error(`❌ Error parsing environment variables:
${JSON.stringify(z.treeifyError(parseResults.error), null, 2)}
`);
  process.exit(1);
}

export type Env = z.infer<typeof envSchema>;
export const ENV: Env = parseResults.data;
export const SERVER_URL = new URL(ENV.SERVER_URL);
