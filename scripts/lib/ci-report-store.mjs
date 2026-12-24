/**
 * Read access to the Playwright reports that CI keeps in a private Cloudflare R2 bucket
 * (see `.github/actions/r2-copy`).
 *
 * Needs an R2 token in the E2E_REPORTS_R2_* variables, from the environment or `.env`.
 */
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { writeFile } from 'node:fs/promises';

const BUCKET = 'jetstream-ci-reports';

/** Returns null when no credentials are configured. */
export function createReportStore(env = process.env) {
  const { E2E_REPORTS_R2_ACCOUNT_ID, E2E_REPORTS_R2_ACCESS_KEY_ID, E2E_REPORTS_R2_SECRET_ACCESS_KEY } = env;
  if (!E2E_REPORTS_R2_ACCOUNT_ID || !E2E_REPORTS_R2_ACCESS_KEY_ID || !E2E_REPORTS_R2_SECRET_ACCESS_KEY) {
    return null;
  }

  const client = new S3Client({
    region: 'auto',
    endpoint: env.E2E_REPORTS_R2_ENDPOINT || `https://${E2E_REPORTS_R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    credentials: { accessKeyId: E2E_REPORTS_R2_ACCESS_KEY_ID, secretAccessKey: E2E_REPORTS_R2_SECRET_ACCESS_KEY },
  });

  return {
    /** Reports and summaries for a run, shaped like GitHub artifacts. The newest attempt wins. */
    async listRunArtifacts(runId) {
      const artifacts = new Map();
      for (const prefix of [`reports/${runId}/`, `summaries/${runId}/`]) {
        const { Contents: objects = [] } = await client.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix }));
        const attemptOf = ({ Key }) => Number(Key.split('/')[2]);
        [...objects]
          .sort((left, right) => attemptOf(left) - attemptOf(right))
          .forEach(({ Key, Size }) => {
            const name = Key.split('/')
              .pop()
              .replace(/\.(zip|json)$/, '');
            artifacts.set(name, { name, key: Key, size_in_bytes: Size, expired: false });
          });
      }
      return [...artifacts.values()];
    },

    async download(key, targetPath) {
      const { Body } = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
      await writeFile(targetPath, await Body.transformToByteArray());
    },
  };
}
