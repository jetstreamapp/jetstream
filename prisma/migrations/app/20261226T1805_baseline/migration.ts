#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/6e98422efd1f25ffabfbde51704b65710a6248fea363de5687123a266e149a70/contract';
import endContract from '../../snapshots/6e98422efd1f25ffabfbde51704b65710a6248fea363de5687123a266e149a70/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  checkExpression,
  col,
  fn,
  lit,
  primaryKey,
  rawSql,
  sql,
} from '@prisma/orm-postgres/migration';
import postgres from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';

const db = postgres({ contract: contractFromJson<End>(endContract) });

function step(description: string, statement: string) {
  return { description, sql: statement };
}

/**
 * DDL the contract cannot express. The runner skips the operation when `isApplied` already holds.
 * A database built by the Prisma 7 migrations never runs this baseline: `scripts/db-migrate.mjs` signs it instead.
 */
function customSql(id: string, label: string, statements: string[], isApplied: string) {
  return rawSql({
    id,
    label,
    operationClass: 'additive',
    target: { id: 'postgres' },
    precheck: [],
    execute: statements.map((statement) => step(label, statement)),
    postcheck: [step(`${label} is in place`, `SELECT EXISTS (${isApplied}) AS "result"`)],
  });
}

function generatedColumn(table: string, column: string, definition: string) {
  return customSql(
    `custom.generatedColumn.${table}.${column}`,
    `Make "${table}"."${column}" a generated column`,
    [`ALTER TABLE "public"."${table}" DROP COLUMN "${column}", ADD COLUMN "${column}" ${definition}`],
    `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${table}' AND column_name = '${column}' AND is_generated = 'ALWAYS'`,
  );
}

function sqlFunction(name: string, definition: string) {
  return customSql(
    `custom.function.${name}`,
    `Create function "${name}"`,
    [definition],
    `SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('public.${name}()')`,
  );
}

function trigger(table: string, name: string, definition: string) {
  return customSql(
    `custom.trigger.${table}.${name}`,
    `Create trigger "${name}" on "${table}"`,
    [definition],
    `SELECT 1 FROM pg_trigger WHERE tgname = '${name}' AND tgrelid = '"public"."${table}"'::regclass`,
  );
}

export default class M extends Migration<never, End> {
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createSchema({ schema: 'public' }),
      this.createExtension({ schema: 'public', extension: 'uuid-ossp' }),
      this.createExtension({ schema: 'public', extension: 'pgcrypto' }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'AuthFactor',
        members: ['otp', 'email'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'AuthProvider',
        members: ['credentials', 'google', 'salesforce', 'saml', 'oidc'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'BlockedEmailDomainSource',
        members: ['MANUAL', 'LIST_SYNC'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'Feature',
        members: [
          'ALL',
          'QUERY',
          'UPDATE_RECORDS',
          'AUTOMATION_CONTROL',
          'PERMISSION_MANAGER',
          'DEPLOYMENT',
          'DEVELOPER_TOOLS',
        ],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'SsoProvider',
        members: ['NONE', 'SAML', 'OIDC'],
      }),
      this.createTable({
        schema: 'public',
        table: 'AuthFactors',
        columns: [
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('enabled', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('secret', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('type', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['userId', 'type'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'AuthIdentity',
        columns: [
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('email', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('emailVerified', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('familyName', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('givenName', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('isPrimary', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('name', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('oidcConfigurationId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('picture', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('provider', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('providerAccountId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('samlConfigurationId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('type', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('username', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['provider', 'providerAccountId'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'EmailActivity',
        columns: [
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('email', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'SERIAL', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('providerId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('status', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('subject', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'LoginActivity',
        columns: [
          col('action', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('email', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('errorMessage', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'SERIAL', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('ipAddress', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('method', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('requestId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('success', 'bool', { notNull: true, codecRef: { codecId: 'pg/bool@1' } }),
          col('teamId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('userAgent', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('userId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'PasswordResetToken',
        columns: [
          col('attempts', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('email', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('expiresAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('token', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'RememberedDevice',
        columns: [
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('deviceId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('expiresAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('ipAddress', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('userAgent', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'User',
        columns: [
          col('appMetadata', 'json', { codecRef: { codecId: 'pg/json@1' } }),
          col('createdAt', 'timestamp(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('email', 'character varying', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('emailVerified', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('failedLoginAttempts', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('forcePasswordReset', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('hasPasswordSet', 'bool', { notNull: true, codecRef: { codecId: 'pg/bool@1' } }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('lastLoggedIn', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('lockedUntil', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('name', 'character varying', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('nickname', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('password', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('passwordResetAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('passwordResetReason', 'character varying(500)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 500 } },
          }),
          col('passwordUpdatedAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('picture', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('tosAcceptedAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('tosAcceptedVersion', 'character varying(20)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 20 } },
          }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'UserPreference',
        columns: [
          col('createdAt', 'timestamp(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('orgExpirationEmailsEnabled', 'bool', {
            notNull: true,
            default: lit(true),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('recordSyncEnabled', 'bool', {
            notNull: true,
            default: lit(true),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('skipFrontdoorLogin', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('soqlQueryFormatOptions', 'json', { codecRef: { codecId: 'pg/json@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'VerificationToken',
        columns: [
          col('expires', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('identifier', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('token', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: '_TeamSharedOrgs',
        columns: [
          col('A', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('B', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['A', 'B'], { name: '_TeamSharedOrgs_AB_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'audit_log',
        columns: [
          col('action', 'character varying(255)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('createdAt', 'timestamp(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('ipAddress', 'character varying(45)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 45 } },
          }),
          col('metadata', 'json', { codecRef: { codecId: 'pg/json@1' } }),
          col('resource', 'character varying(255)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('resourceId', 'character varying(255)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('teamId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('userAgent', 'character varying(500)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 500 } },
          }),
          col('userId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'billing_account',
        columns: [
          col('createdAt', 'timestamp(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('customerId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('manualBilling', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'blocked_email_domain',
        columns: [
          col('blocked', 'bool', {
            notNull: true,
            default: lit(true),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('comments', 'character varying(500)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 500 } },
          }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('domain', 'character varying(255)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('source', '"BlockedEmailDomainSource"', {
            notNull: true,
            default: lit('MANUAL'),
            codecRef: {
              codecId: 'pg/enum@1',
              typeParams: { typeName: 'BlockedEmailDomainSource' },
            },
          }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'blocked_email_domain_domain_lowercase',
            sql`((domain)::text = lower((domain)::text))`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'cache_entry',
        columns: [
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('expiresAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('key', 'character varying(512)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 512 } },
          }),
          col('value', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['key'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'domain_verification',
        columns: [
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('domain', 'character varying(255)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('expiresAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`(now() + '7 days'::interval)`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('status', 'character varying(50)', {
            notNull: true,
            default: lit('PENDING'),
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 50 } },
          }),
          col('teamId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('verificationCode', 'character varying(255)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('verifiedAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'email_change_request',
        columns: [
          col('cancelTokenHash', 'character(64)', {
            notNull: true,
            codecRef: { codecId: 'sql/char@1', typeParams: { length: 64 } },
          }),
          col('confirmTokenHash', 'character(64)', {
            notNull: true,
            codecRef: { codecId: 'sql/char@1', typeParams: { length: 64 } },
          }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('currentEmail', 'character varying(254)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 254 } },
          }),
          col('expiresAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('failureReason', 'character varying(64)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 64 } },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('newEmail', 'character varying(254)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 254 } },
          }),
          col('requestedAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('requestedIpAddress', 'character varying(45)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 45 } },
          }),
          col('requestedUserAgent', 'character varying(500)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 500 } },
          }),
          col('resolvedAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('resolvedIpAddress', 'character varying(45)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 45 } },
          }),
          col('resolvedUserAgent', 'character varying(500)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 500 } },
          }),
          col('resolvedVia', 'character varying(30)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 30 } },
          }),
          col('status', 'character varying(20)', {
            notNull: true,
            default: lit('PENDING'),
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 20 } },
          }),
          col('stepUpMethod', 'character varying(20)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 20 } },
          }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'entitlement',
        columns: [
          col('analysisTools', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('chromeExtension', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('desktop', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('googleDrive', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('recordSync', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('salesforceCanvas', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'feature_flag_override',
        columns: [
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('enabled', 'bool', {
            notNull: true,
            default: lit(true),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('key', 'character varying(255)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('teamId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('userId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'feature_flag_override_scope_check',
            sql`(("userId" IS NOT NULL) <> ("teamId" IS NOT NULL))`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'jetstream_organization',
        columns: [
          col('createdAt', 'timestamp(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('description', 'character varying(255)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('name', 'character varying(60)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 60 } },
          }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'login_configuration',
        columns: [
          col('allowIdentityLinking', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('allowedMfaMethods', '"AuthFactor"[]', {
            default: lit(['otp', 'email']),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'AuthFactor' }, many: true },
          }),
          col('allowedProviders', '"AuthProvider"[]', {
            default: lit(['credentials', 'google', 'salesforce']),
            codecRef: {
              codecId: 'pg/enum@1',
              typeParams: { typeName: 'AuthProvider' },
              many: true,
            },
          }),
          col('autoAddToTeam', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('createdById', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('domains', 'character varying(255)[]', {
            default: lit([]),
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 }, many: true },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('requireMfa', 'bool', {
            notNull: true,
            default: lit(true),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('ssoBypassEnabled', 'bool', {
            notNull: true,
            default: lit(true),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('ssoBypassEnabledRoles', 'character varying(50)[]', {
            default: lit(['ADMIN']),
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 50 }, many: true },
          }),
          col('ssoEnabled', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('ssoJitProvisioningEnabled', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('ssoProvider', '"SsoProvider"', {
            notNull: true,
            default: lit('NONE'),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'SsoProvider' } },
          }),
          col('ssoRequireMfa', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('teamId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('updatedById', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'mailgun_webhook_event',
        columns: [
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('deliveryAttemptNo', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('deliveryCertVerified', 'bool', { codecRef: { codecId: 'pg/bool@1' } }),
          col('deliveryCode', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('deliveryDescription', 'character varying(2048)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 2048 } },
          }),
          col('deliveryEnhancedCode', 'character varying(50)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 50 } },
          }),
          col('deliveryMessage', 'character varying(2048)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 2048 } },
          }),
          col('deliveryMxHost', 'character varying(255)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('deliverySessionSeconds', 'float8', { codecRef: { codecId: 'pg/float8@1' } }),
          col('deliveryTls', 'bool', { codecRef: { codecId: 'pg/bool@1' } }),
          col('envelopeSender', 'character varying(255)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('envelopeSendingIp', 'character varying(50)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 50 } },
          }),
          col('envelopeTransport', 'character varying(20)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 20 } },
          }),
          col('event', 'character varying(50)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 50 } },
          }),
          col('eventId', 'character varying(255)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('flags', 'json', { codecRef: { codecId: 'pg/json@1' } }),
          col('fromAddress', 'character varying(255)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('logLevel', 'character varying(20)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 20 } },
          }),
          col('messageId', 'character varying(255)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('messageSize', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('recipient', 'character varying(255)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('recipientDomain', 'character varying(255)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('recipientProvider', 'character varying(100)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 100 } },
          }),
          col('subject', 'character varying(2048)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 2048 } },
          }),
          col('tags', 'text[]', {
            default: lit([]),
            codecRef: { codecId: 'pg/text@1', many: true },
          }),
          col('timestamp', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('toAddress', 'character varying(255)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('userVariables', 'json', { codecRef: { codecId: 'pg/json@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'password_history',
        columns: [
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('password', 'character varying', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'rate_limit_hits',
        columns: [
          col('expires_at', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('hits', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('key', 'character varying(512)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 512 } },
          }),
        ],
        constraints: [primaryKey(['key'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'salesforce_api',
        columns: [
          col('body', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('createdAt', 'timestamp(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('description', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('groupDescription', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('groupName', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('header', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('method', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('name', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('url', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'salesforce_canvas_org',
        columns: [
          col('authorizedByUserId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('createdAt', 'timestamp(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('instanceUrl', 'character varying', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('isSandbox', 'bool', { codecRef: { codecId: 'pg/bool@1' } }),
          col('jetstreamUserId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('myDomainBase', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('orgName', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('organizationId', 'character varying(18)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 18 } },
          }),
          col('status', 'character varying(20)', {
            notNull: true,
            default: lit('ACTIVE'),
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 20 } },
          }),
          col('teamId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'salesforce_canvas_org_owner_check',
            sql`(("jetstreamUserId" IS NOT NULL) <> ("teamId" IS NOT NULL))`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'salesforce_org',
        columns: [
          col('accessToken', 'character varying', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('apiVersion', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('color', 'character varying(10)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 10 } },
          }),
          col('connectionError', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('createdAt', 'timestamp(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('displayName', 'character varying', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('email', 'character varying', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('expirationScheduledFor', 'timestamp(6)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('filterText', 'character varying', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('id', 'SERIAL', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('instanceUrl', 'character varying', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('jetstreamOrganizationId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('jetstreamUrl', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('jetstreamUserId', 'character varying', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('jetstreamUserId2', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('label', 'character varying(100)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 100 } },
          }),
          col('lastActivityAt', 'timestamp(6)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('lastExpirationNotificationAt', 'timestamp(6)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('loginUrl', 'character varying', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('nextExpirationNotificationDate', 'timestamp(6)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('orgCountry', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('orgInstanceName', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('orgIsSandbox', 'bool', { codecRef: { codecId: 'pg/bool@1' } }),
          col('orgLanguageLocaleKey', 'character varying', {
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('orgName', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('orgNamespacePrefix', 'character varying', {
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('orgOrganizationType', 'character varying', {
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('orgTrialExpirationDate', 'date', { codecRef: { codecId: 'pg/date-string@1' } }),
          col('organizationId', 'character varying(18)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 18 } },
          }),
          col('thumbnail', 'character varying', { codecRef: { codecId: 'sql/varchar@1' } }),
          col('uniqueId', 'character varying', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('userId', 'character varying(18)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 18 } },
          }),
          col('username', 'character varying', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'sessions',
        columns: [
          col('createdAt', 'timestamp(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('expire', 'timestamp(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('sess', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('sid', 'character varying', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1' },
          }),
          col('user_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['sid'], { name: 'session_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'sso_oidc_configurations',
        columns: [
          col('attributeMapping', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('authorizationEndpoint', 'text', {
            notNull: true,
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('clientId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('clientSecret', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('endSessionEndpoint', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('issuer', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('jwksUri', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('loginConfigId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('name', 'character varying(255)', {
            notNull: true,
            default: lit('OIDC Configuration'),
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('responseType', 'text', {
            notNull: true,
            default: lit('code'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('scopes', 'text[]', {
            default: lit(['openid', 'email', 'profile']),
            codecRef: { codecId: 'pg/text@1', many: true },
          }),
          col('tokenEndpoint', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('userinfoEndpoint', 'text', { codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'sso_saml_configurations',
        columns: [
          col('acsUrl', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('attributeMapping', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('entityId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('idpCertificate', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('idpCertificateExpiresAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('idpEntityId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('idpMetadataUrl', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('idpMetadataXml', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('idpSsoUrl', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('lastCertNotificationAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('loginConfigId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('name', 'character varying(255)', {
            notNull: true,
            default: lit('SAML Configuration'),
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('nameIdFormat', 'text', {
            notNull: true,
            default: lit('urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('nextCertNotificationDate', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('signRequests', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('singleLogoutUrl', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('spCertificate', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('spPrivateKey', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('wantAssertionsSigned', 'bool', {
            notNull: true,
            default: lit(true),
            codecRef: { codecId: 'pg/bool@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'stripe_customer_owner',
        columns: [
          col('customerId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('teamId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('userId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['customerId'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'subscription',
        columns: [
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('customerId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('priceId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('productId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('status', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('subscriptionId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'team',
        columns: [
          col('billingStatus', 'character varying(50)', {
            notNull: true,
            default: lit('ACTIVE'),
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 50 } },
          }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('createdById', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('name', 'character varying(255)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('status', 'character varying(50)', {
            notNull: true,
            default: lit('ACTIVE'),
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 50 } },
          }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('updatedById', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'team_access_profile',
        columns: [
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('createdById', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('description', 'character varying(500)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 500 } },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('isDefault', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('name', 'character varying(100)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 100 } },
          }),
          col('policy', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('teamId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('updatedById', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('version', 'int4', {
            notNull: true,
            default: lit(1),
            codecRef: { codecId: 'pg/int4@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'team_billing_account',
        columns: [
          col('createdAt', 'timestamp(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('customerId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('includedSeats', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('licenseCountLimit', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('manualBilling', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('pendingSeatEffectiveAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('pendingSeatQuantity', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('seatPeriodEnd', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('seatQuantity', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('seatScheduleId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('seatSubscriptionItemId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('teamId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'team_entitlement',
        columns: [
          col('analysisTools', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('chromeExtension', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('desktop', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('googleDrive', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('recordSync', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('salesforceCanvas', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('teamId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'team_member',
        columns: [
          col('accessProfileId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('createdById', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('features', '"Feature"[]', {
            default: lit(['ALL']),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'Feature' }, many: true },
          }),
          col('role', 'character varying(50)', {
            notNull: true,
            default: lit('MEMBER'),
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 50 } },
          }),
          col('status', 'character varying(50)', {
            notNull: true,
            default: lit('ACTIVE'),
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 50 } },
          }),
          col('teamId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('updatedById', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['teamId', 'userId'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'team_member_invitation',
        columns: [
          col('accessProfileId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('createdById', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('email', 'character varying(255)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('expiresAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('features', '"Feature"[]', {
            default: lit(['ALL']),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'Feature' }, many: true },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('lastSentAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('role', 'character varying(50)', {
            notNull: true,
            default: lit('MEMBER'),
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 50 } },
          }),
          col('teamId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('token', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('updatedById', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'team_subscription',
        columns: [
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('customerId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('priceId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('productId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('status', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('subscriptionId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('teamId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'user_sync_data',
        columns: [
          col('clientUpdatedAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('createdAt', 'timestamp(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('data', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('deletedAt', 'timestamp(6)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('entity', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('hashedKey', 'character(40)', {
            notNull: true,
            codecRef: { codecId: 'sql/char@1', typeParams: { length: 40 } },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('key', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('orgId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('revision', 'int8', {
            notNull: true,
            default: lit('0'),
            codecRef: { codecId: 'pg/int8@1' },
          }),
          col('updatedAt', 'timestamp(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 6 } },
          }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'user_sync_state',
        columns: [
          col('revision', 'int8', {
            notNull: true,
            default: lit('0'),
            codecRef: { codecId: 'pg/int8@1' },
          }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['userId'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'web_extension_token',
        columns: [
          col('appVersion', 'character varying(100)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 100 } },
          }),
          col('arch', 'character varying(100)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 100 } },
          }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('deviceId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('emailMfaVerified', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('expiresAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'uuid', {
            notNull: true,
            default: fn(sql`uuid_generate_v4()`),
            codecRef: { codecId: 'pg/uuid@1' },
          }),
          col('ipAddress', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('osVersion', 'character varying(100)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 100 } },
          }),
          col('platform', 'character varying(100)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 100 } },
          }),
          col('provider', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('providerAccountId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('runtimeVersion', 'character varying(100)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 100 } },
          }),
          col('source', 'text', {
            notNull: true,
            default: lit('BROWSER_EXTENSION'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('token', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('tokenHash', 'character varying(64)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 64 } },
          }),
          col('type', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('userAgent', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      generatedColumn('User', 'hasPasswordSet', 'boolean GENERATED ALWAYS AS (password IS NOT NULL) STORED NOT NULL'),
      generatedColumn('sessions', 'user_id', "uuid GENERATED ALWAYS AS ((sess->'user'->>'id')::uuid) STORED NOT NULL"),
      this.createIndex({
        schema: 'public',
        table: 'LoginActivity',
        index: 'LoginActivity_createdAt_idx',
        columns: ['createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'LoginActivity',
        index: 'LoginActivity_teamId_createdAt_id_idx',
        columns: ['teamId', 'createdAt', 'id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'LoginActivity',
        index: 'LoginActivity_userId_createdAt_id_idx',
        columns: ['userId', 'createdAt', 'id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'PasswordResetToken',
        index: 'PasswordResetToken_email_token_key',
        columns: ['email', 'token'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'PasswordResetToken',
        index: 'PasswordResetToken_token_key',
        columns: ['token'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'RememberedDevice',
        index: 'RememberedDevice_deviceId_key',
        columns: ['deviceId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'User',
        index: 'User_email_idx',
        columns: ['email'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'UserPreference',
        index: 'UserPreference_userId_key',
        columns: ['userId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'VerificationToken',
        index: 'VerificationToken_identifier_token_key',
        columns: ['identifier', 'token'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: '_TeamSharedOrgs',
        index: '_TeamSharedOrgs_B_index',
        columns: ['B'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'audit_log',
        index: 'audit_log_action_createdAt_idx',
        columns: ['action', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'audit_log',
        index: 'audit_log_resource_resourceId_createdAt_idx',
        columns: ['resource', 'resourceId', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'audit_log',
        index: 'audit_log_teamId_createdAt_idx',
        columns: ['teamId', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'audit_log',
        index: 'audit_log_userId_createdAt_idx',
        columns: ['userId', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'billing_account',
        index: 'billing_account_customerId_key',
        columns: ['customerId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'billing_account',
        index: 'billing_account_userId_key',
        columns: ['userId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'billing_account',
        index: 'unique_customer',
        columns: ['userId', 'customerId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'blocked_email_domain',
        index: 'blocked_email_domain_domain_key',
        columns: ['domain'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'cache_entry',
        index: 'cache_entry_expiresAt_idx',
        columns: ['expiresAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'domain_verification',
        index: 'domain_verification_domain_key',
        columns: ['domain'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'email_change_request',
        index: 'email_change_request_cancelTokenHash_key',
        columns: ['cancelTokenHash'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'email_change_request',
        index: 'email_change_request_confirmTokenHash_key',
        columns: ['confirmTokenHash'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'email_change_request',
        index: 'email_change_request_newEmail_idx',
        columns: ['newEmail'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'email_change_request',
        index: 'email_change_request_one_pending_per_user',
        columns: ['userId'],
        extras: { where: sql`((status)::text = 'PENDING'::text)`, unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'email_change_request',
        index: 'email_change_request_status_expiresAt_idx',
        columns: ['status', 'expiresAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'email_change_request',
        index: 'email_change_request_userId_createdAt_idx',
        columns: ['userId', { name: 'createdAt', direction: 'desc' }],
      }),
      this.createIndex({
        schema: 'public',
        table: 'entitlement',
        index: 'entitlement_userId_key',
        columns: ['userId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'feature_flag_override',
        index: 'feature_flag_override_teamId_idx',
        columns: ['teamId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'feature_flag_override',
        index: 'feature_flag_override_userId_idx',
        columns: ['userId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'feature_flag_override',
        index: 'unique_feature_flag_team',
        columns: ['key', 'teamId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'feature_flag_override',
        index: 'unique_feature_flag_user',
        columns: ['key', 'userId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'login_configuration',
        index: 'login_configuration_domains_idx',
        columns: ['domains'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'login_configuration',
        index: 'login_configuration_teamId_key',
        columns: ['teamId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'mailgun_webhook_event',
        index: 'mailgun_webhook_event_createdAt_idx',
        columns: ['createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'mailgun_webhook_event',
        index: 'mailgun_webhook_event_deliveryCode_event_idx',
        columns: ['deliveryCode', 'event'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'mailgun_webhook_event',
        index: 'mailgun_webhook_event_event_createdAt_idx',
        columns: ['event', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'mailgun_webhook_event',
        index: 'mailgun_webhook_event_recipientDomain_createdAt_idx',
        columns: ['recipientDomain', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'mailgun_webhook_event',
        index: 'mailgun_webhook_event_recipient_createdAt_idx',
        columns: ['recipient', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'mailgun_webhook_event',
        index: 'mailgun_webhook_event_timestamp_idx',
        columns: ['timestamp'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'password_history',
        index: 'password_history_userId_createdAt_idx',
        columns: ['userId', { name: 'createdAt', direction: 'desc' }],
      }),
      this.createIndex({
        schema: 'public',
        table: 'rate_limit_hits',
        index: 'rate_limit_hits_expires_at_idx',
        columns: ['expires_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'salesforce_canvas_org',
        index: 'salesforce_canvas_org_jetstreamUserId_idx',
        columns: ['jetstreamUserId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'salesforce_canvas_org',
        index: 'salesforce_canvas_org_myDomainBase_idx',
        columns: ['myDomainBase'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'salesforce_canvas_org',
        index: 'salesforce_canvas_org_organizationId_key',
        columns: ['organizationId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'salesforce_canvas_org',
        index: 'salesforce_canvas_org_teamId_idx',
        columns: ['teamId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'salesforce_org',
        index: 'salesforce_org_expirationScheduledFor_idx',
        columns: ['expirationScheduledFor'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'salesforce_org',
        index: 'salesforce_org_jetstreamOrganizationId_idx',
        columns: ['jetstreamOrganizationId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'salesforce_org',
        index: 'salesforce_org_nextExpirationNotificationDate_idx',
        columns: ['nextExpirationNotificationDate'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'salesforce_org',
        index: 'unique_org',
        columns: ['jetstreamUserId2', 'uniqueId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'sessions',
        index: 'IDX_session_expire',
        columns: ['expire'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'sessions',
        index: 'idx_sessions_user_expire_sid',
        columns: [
          'user_id',
          { name: 'createdAt', direction: 'desc' },
          { name: 'sid', direction: 'desc' },
        ],
      }),
      this.createIndex({
        schema: 'public',
        table: 'sso_oidc_configurations',
        index: 'sso_oidc_configurations_loginConfigId_key',
        columns: ['loginConfigId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'sso_saml_configurations',
        index: 'sso_saml_configurations_loginConfigId_key',
        columns: ['loginConfigId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'sso_saml_configurations',
        index: 'sso_saml_configurations_nextCertNotificationDate_idx',
        columns: ['nextCertNotificationDate'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'subscription',
        index: 'unique_subscription',
        columns: ['userId', 'subscriptionId', 'priceId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'team_access_profile',
        index: 'team_access_profile_teamId_name_key',
        columns: ['teamId', 'name'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'team_billing_account',
        index: 'team_billing_account_customerId_key',
        columns: ['customerId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'team_billing_account',
        index: 'team_billing_account_teamId_key',
        columns: ['teamId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'team_billing_account',
        index: 'unique_team_customer',
        columns: ['teamId', 'customerId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'team_entitlement',
        index: 'team_entitlement_teamId_key',
        columns: ['teamId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'team_member',
        index: 'team_member_accessProfileId_idx',
        columns: ['accessProfileId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'team_member',
        index: 'team_member_userId_key',
        columns: ['userId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'team_member_invitation',
        index: 'team_member_invitation_accessProfileId_idx',
        columns: ['accessProfileId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'team_member_invitation',
        index: 'team_member_invitation_teamId_expiresAt_idx',
        columns: ['teamId', 'expiresAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'team_member_invitation',
        index: 'team_member_invitation_token_key',
        columns: ['token'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'team_member_invitation',
        index: 'unique_team_email',
        columns: ['teamId', 'email'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'team_subscription',
        index: 'team_subscription_teamId_status_idx',
        columns: ['teamId', 'status'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'team_subscription',
        index: 'unique_team_subscription',
        columns: ['teamId', 'subscriptionId', 'priceId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'user_sync_data',
        index: 'user_hashed_key_org',
        columns: ['userId', 'hashedKey', 'orgId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'user_sync_data',
        index: 'user_sync_data_deletedAt_idx',
        columns: ['deletedAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'user_sync_data',
        index: 'user_sync_data_userId_entity_updatedAt_idx',
        columns: ['userId', 'entity', 'updatedAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'user_sync_data',
        index: 'user_sync_data_user_hashed_key',
        columns: ['userId', 'hashedKey'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'user_sync_data',
        index: 'user_sync_data_user_revision',
        columns: ['userId', 'revision'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'web_extension_token',
        index: 'web_extension_token_type_tokenHash_deviceId_key',
        columns: ['type', 'tokenHash', 'deviceId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'web_extension_token',
        index: 'web_extension_token_type_userId_deviceId_key',
        columns: ['type', 'userId', 'deviceId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'web_extension_token',
        index: 'web_extension_token_userId_provider_providerAccountId_idx',
        columns: ['userId', 'provider', 'providerAccountId'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'AuthFactors',
        foreignKey: {
          name: 'AuthFactors_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'AuthIdentity',
        foreignKey: {
          name: 'AuthIdentity_oidcConfigurationId_fkey',
          columns: ['oidcConfigurationId'],
          references: { schema: 'public', table: 'sso_oidc_configurations', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'AuthIdentity',
        foreignKey: {
          name: 'AuthIdentity_samlConfigurationId_fkey',
          columns: ['samlConfigurationId'],
          references: { schema: 'public', table: 'sso_saml_configurations', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'AuthIdentity',
        foreignKey: {
          name: 'AuthIdentity_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'LoginActivity',
        foreignKey: {
          name: 'LoginActivity_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'PasswordResetToken',
        foreignKey: {
          name: 'PasswordResetToken_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'RememberedDevice',
        foreignKey: {
          name: 'RememberedDevice_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'UserPreference',
        foreignKey: {
          name: 'UserPreference_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: '_TeamSharedOrgs',
        foreignKey: {
          name: '_TeamSharedOrgs_B_fkey',
          columns: ['B'],
          references: { schema: 'public', table: 'team', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: '_TeamSharedOrgs',
        foreignKey: {
          name: '_TeamSharedOrgs_A_fkey',
          columns: ['A'],
          references: { schema: 'public', table: 'salesforce_org', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'audit_log',
        foreignKey: {
          name: 'audit_log_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'billing_account',
        foreignKey: {
          name: 'billing_account_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'domain_verification',
        foreignKey: {
          name: 'domain_verification_teamId_fkey',
          columns: ['teamId'],
          references: { schema: 'public', table: 'team', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'email_change_request',
        foreignKey: {
          name: 'email_change_request_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'entitlement',
        foreignKey: {
          name: 'entitlement_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'feature_flag_override',
        foreignKey: {
          name: 'feature_flag_override_teamId_fkey',
          columns: ['teamId'],
          references: { schema: 'public', table: 'team', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'feature_flag_override',
        foreignKey: {
          name: 'feature_flag_override_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'jetstream_organization',
        foreignKey: {
          name: 'jetstream_organization_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'login_configuration',
        foreignKey: {
          name: 'login_configuration_teamId_fkey',
          columns: ['teamId'],
          references: { schema: 'public', table: 'team', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'login_configuration',
        foreignKey: {
          name: 'login_configuration_createdById_fkey',
          columns: ['createdById'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'login_configuration',
        foreignKey: {
          name: 'login_configuration_updatedById_fkey',
          columns: ['updatedById'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'password_history',
        foreignKey: {
          name: 'password_history_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'salesforce_canvas_org',
        foreignKey: {
          name: 'salesforce_canvas_org_jetstreamUserId_fkey',
          columns: ['jetstreamUserId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'salesforce_canvas_org',
        foreignKey: {
          name: 'salesforce_canvas_org_teamId_fkey',
          columns: ['teamId'],
          references: { schema: 'public', table: 'team', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'salesforce_org',
        foreignKey: {
          name: 'salesforce_org_jetstreamOrganizationId_fkey',
          columns: ['jetstreamOrganizationId'],
          references: { schema: 'public', table: 'jetstream_organization', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'salesforce_org',
        foreignKey: {
          name: 'salesforce_org_jetstreamUserId2_fkey',
          columns: ['jetstreamUserId2'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'sso_oidc_configurations',
        foreignKey: {
          name: 'sso_oidc_configurations_loginConfigId_fkey',
          columns: ['loginConfigId'],
          references: { schema: 'public', table: 'login_configuration', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'sso_saml_configurations',
        foreignKey: {
          name: 'sso_saml_configurations_loginConfigId_fkey',
          columns: ['loginConfigId'],
          references: { schema: 'public', table: 'login_configuration', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'subscription',
        foreignKey: {
          name: 'subscription_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'subscription',
        foreignKey: {
          name: 'subscription_customerId_fkey',
          columns: ['customerId'],
          references: { schema: 'public', table: 'billing_account', columns: ['customerId'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team',
        foreignKey: {
          name: 'team_createdById_fkey',
          columns: ['createdById'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team',
        foreignKey: {
          name: 'team_updatedById_fkey',
          columns: ['updatedById'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_access_profile',
        foreignKey: {
          name: 'team_access_profile_teamId_fkey',
          columns: ['teamId'],
          references: { schema: 'public', table: 'team', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_access_profile',
        foreignKey: {
          name: 'team_access_profile_createdById_fkey',
          columns: ['createdById'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_access_profile',
        foreignKey: {
          name: 'team_access_profile_updatedById_fkey',
          columns: ['updatedById'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_billing_account',
        foreignKey: {
          name: 'team_billing_account_teamId_fkey',
          columns: ['teamId'],
          references: { schema: 'public', table: 'team', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_entitlement',
        foreignKey: {
          name: 'team_entitlement_teamId_fkey',
          columns: ['teamId'],
          references: { schema: 'public', table: 'team', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_member',
        foreignKey: {
          name: 'team_member_accessProfileId_fkey',
          columns: ['accessProfileId'],
          references: { schema: 'public', table: 'team_access_profile', columns: ['id'] },
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_member',
        foreignKey: {
          name: 'team_member_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_member',
        foreignKey: {
          name: 'team_member_teamId_fkey',
          columns: ['teamId'],
          references: { schema: 'public', table: 'team', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_member',
        foreignKey: {
          name: 'team_member_createdById_fkey',
          columns: ['createdById'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_member',
        foreignKey: {
          name: 'team_member_updatedById_fkey',
          columns: ['updatedById'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_member_invitation',
        foreignKey: {
          name: 'team_member_invitation_accessProfileId_fkey',
          columns: ['accessProfileId'],
          references: { schema: 'public', table: 'team_access_profile', columns: ['id'] },
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_member_invitation',
        foreignKey: {
          name: 'team_member_invitation_teamId_fkey',
          columns: ['teamId'],
          references: { schema: 'public', table: 'team', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_member_invitation',
        foreignKey: {
          name: 'team_member_invitation_createdById_fkey',
          columns: ['createdById'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_member_invitation',
        foreignKey: {
          name: 'team_member_invitation_updatedById_fkey',
          columns: ['updatedById'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_subscription',
        foreignKey: {
          name: 'team_subscription_teamId_fkey',
          columns: ['teamId'],
          references: { schema: 'public', table: 'team', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'team_subscription',
        foreignKey: {
          name: 'team_subscription_customerId_fkey',
          columns: ['customerId'],
          references: { schema: 'public', table: 'team_billing_account', columns: ['customerId'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'user_sync_data',
        foreignKey: {
          name: 'user_sync_data_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'user_sync_state',
        foreignKey: {
          name: 'user_sync_state_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'web_extension_token',
        foreignKey: {
          name: 'web_extension_token_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      sqlFunction(
        'user_sync_data_assign_revision',
        `CREATE FUNCTION user_sync_data_assign_revision() RETURNS trigger AS $$
BEGIN
  INSERT INTO "user_sync_state" ("userId", "revision")
  VALUES (NEW."userId", 1)
  ON CONFLICT ("userId") DO UPDATE SET "revision" = "user_sync_state"."revision" + 1
  RETURNING "revision" INTO NEW."revision";
  RETURN NEW;
END;
$$ LANGUAGE plpgsql`,
      ),
      trigger(
        'user_sync_data',
        'user_sync_data_assign_revision',
        'CREATE TRIGGER user_sync_data_assign_revision BEFORE INSERT OR UPDATE ON "user_sync_data" FOR EACH ROW EXECUTE FUNCTION user_sync_data_assign_revision()',
      ),
      sqlFunction(
        'sync_stripe_customer_owner',
        `CREATE FUNCTION sync_stripe_customer_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  personal boolean := TG_TABLE_NAME = 'billing_account';
  uid uuid;
  tid uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD."customerId" = NEW."customerId" AND to_jsonb(OLD)->>TG_ARGV[0] = to_jsonb(NEW)->>TG_ARGV[0] THEN
      RETURN NULL;
    END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(OLD."customerId", 193741));
    UPDATE stripe_customer_owner SET
      "userId" = CASE WHEN personal THEN NULL ELSE "userId" END,
      "teamId" = CASE WHEN personal THEN "teamId" ELSE NULL END
    WHERE "customerId" = OLD."customerId";
    DELETE FROM stripe_customer_owner WHERE "customerId" = OLD."customerId" AND "userId" IS NULL AND "teamId" IS NULL;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW."customerId", 193741));
    IF personal THEN uid := NEW."userId"; ELSE tid := NEW."teamId"; END IF;
    INSERT INTO stripe_customer_owner ("customerId", "userId", "teamId") VALUES (NEW."customerId", uid, tid);
  END IF;
  RETURN NULL;
END $$`,
      ),
      trigger(
        'billing_account',
        'sync_stripe_customer_owner',
        `CREATE TRIGGER sync_stripe_customer_owner AFTER INSERT OR DELETE OR UPDATE OF "userId", "customerId" ON billing_account FOR EACH ROW EXECUTE FUNCTION sync_stripe_customer_owner('userId')`,
      ),
      trigger(
        'team_billing_account',
        'sync_stripe_customer_owner',
        `CREATE TRIGGER sync_stripe_customer_owner AFTER INSERT OR DELETE OR UPDATE OF "teamId", "customerId" ON team_billing_account FOR EACH ROW EXECUTE FUNCTION sync_stripe_customer_owner('teamId')`,
      ),
      this.dataTransform(this.endContract, 'seed-blocked-email-domains', {
        // Raw only because the query builder cannot ask "is this table empty?"
        check: () =>
          db.raw.sql`SELECT 1 AS "pending" WHERE NOT EXISTS (SELECT 1 FROM "blocked_email_domain")`.returnsRow({ pending: 'pg/int4@1' }).build(),
        run: () =>
          db.sql.public.blocked_email_domain.insert([
            { domain: 'privaterelay.appleid.com', blocked: false, source: 'MANUAL', comments: 'Apple Hide My Email', updatedAt: new Date() },
            { domain: 'icloud.com', blocked: false, source: 'MANUAL', comments: 'Apple iCloud Mail', updatedAt: new Date() },
            { domain: 'mozmail.com', blocked: false, source: 'MANUAL', comments: 'Firefox Relay', updatedAt: new Date() },
            { domain: 'relay.firefox.com', blocked: false, source: 'MANUAL', comments: 'Firefox Relay', updatedAt: new Date() },
            { domain: 'duck.com', blocked: false, source: 'MANUAL', comments: 'DuckDuckGo Email Protection', updatedAt: new Date() },
            { domain: 'simplelogin.com', blocked: false, source: 'MANUAL', comments: 'SimpleLogin', updatedAt: new Date() },
            { domain: 'simplelogin.io', blocked: false, source: 'MANUAL', comments: 'SimpleLogin', updatedAt: new Date() },
            { domain: 'anonaddy.com', blocked: false, source: 'MANUAL', comments: 'addy.io (formerly AnonAddy)', updatedAt: new Date() },
            { domain: 'anonaddy.me', blocked: false, source: 'MANUAL', comments: 'addy.io (formerly AnonAddy)', updatedAt: new Date() },
            { domain: 'addy.io', blocked: false, source: 'MANUAL', comments: 'addy.io', updatedAt: new Date() },
          ]),
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
