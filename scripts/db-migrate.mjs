/**
 * `pnpm db:migrate`: applies pending migrations, first signing a database that the Prisma 7 migrations built.
 *
 * `prisma db migrate` treats an unsigned database as empty and would run the whole baseline against it. Signing records
 * that the database is already at the baseline, after `db sign` has verified that its schema matches. Empty and already
 * signed databases go straight to `db migrate`.
 */
import { spawnSync } from 'node:child_process';
import 'dotenv/config';
import pg from 'pg';

const BASELINE_MIGRATION = '20261226T1805_baseline';
const LAST_PRISMA_7_MIGRATION = '20261221120000_external_email_mfa';

const args = process.argv.slice(2);
const dbArgIndex = args.indexOf('--db');
const connectionString = dbArgIndex >= 0 ? args[dbArgIndex + 1] : process.env.JETSTREAM_POSTGRES_DBURI;

function prisma(commandArgs) {
  const { status, error } = spawnSync('prisma', commandArgs, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (error) {
    throw error;
  }
  if (status !== 0) {
    process.exit(status ?? 1);
  }
}

/** True for a database with Prisma 7 migration history and no Prisma 8 signature */
async function needsSigning() {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const {
      rows: [tables],
    } = await client.query(
      `SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS "hasHistory",
              to_regclass('prisma_contract.marker') IS NOT NULL AS "hasMarkerTable"`,
    );
    if (!tables.hasHistory) {
      return false;
    }
    if (tables.hasMarkerTable) {
      const { rowCount } = await client.query(`SELECT 1 FROM prisma_contract.marker WHERE "space" = 'app'`);
      if (rowCount) {
        return false;
      }
    }

    // The old migration files are gone, so a database that is behind cannot be brought up to date from here
    const {
      rows: [history],
    } = await client.query(
      `SELECT count(*) FILTER (WHERE "finished_at" IS NULL AND "rolled_back_at" IS NULL)::int AS "failed",
              count(*) FILTER (WHERE "migration_name" = $1 AND "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL)::int AS "current"
       FROM "_prisma_migrations"`,
      [LAST_PRISMA_7_MIGRATION],
    );
    if (history.failed || !history.current) {
      throw new Error(
        `This database has unfinished or missing Prisma 7 migrations (expected ${LAST_PRISMA_7_MIGRATION}). ` +
          'Apply them with the last release built on Prisma 7, then migrate again.',
      );
    }
    return true;
  } finally {
    await client.end();
  }
}

// Without a connection string, `db migrate` reports the problem itself
if (connectionString && (await needsSigning())) {
  console.log('[db:migrate] Signing a database built by the Prisma 7 migrations');
  prisma(['db', 'sign', BASELINE_MIGRATION, '--no-advance-ref', ...(dbArgIndex >= 0 ? ['--db', connectionString] : [])]);
}

prisma(['db', 'migrate', ...args]);
