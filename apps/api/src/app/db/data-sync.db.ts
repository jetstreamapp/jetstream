import { prisma } from '@jetstream/api-config';
import { requireRow, type DbExecutor, type Models, type TransactionClient } from '@jetstream/prisma';
import { clampSyncClientTime, ExistingSyncRow, getSyncClientEditTime, groupByFlat, resolveSyncOp } from '@jetstream/shared/utils';
import {
  MAX_SYNC_RECORDS_PER_PUSH,
  MAX_SYNC_V2_PULL,
  Maybe,
  PullResponse,
  SyncRecordOperation,
  SyncRecordOperationCreateUpdate,
  SyncRecordOperationDelete,
  SyncV2Op,
  SyncV2OpResult,
  SyncV2OpSchema,
  SyncV2Record,
  SyncV2Response,
} from '@jetstream/types';
import type { Scalars } from '@prisma/orm-postgres/components/runtime';
import { and, or } from '@prisma/orm-postgres/orm-client';
import { param } from '@prisma/orm-postgres/runtime';
import { isAfter, subMilliseconds } from 'date-fns';
import clamp from 'lodash/clamp';
import isNil from 'lodash/isNil';
import crypto from 'node:crypto';

export const MIN_PULL = 25;
export const MAX_PULL = 100;

export const MAX_SYNC = MAX_SYNC_RECORDS_PER_PUSH;

/**
 * Cursor for a response that does not cover everything a v1 client may be missing. v1 clients store the
 * `updatedAt` of every push response and socket event as their pull cursor, so any later value could move
 * them past records they were never sent. Starting over only re-sends records, which they apply by key.
 */
export const SYNC_CURSOR_START = new Date(0);

/**
 * FIXME: After browser and browser extension get updated, remove server-side hashing
 */
export const hashRecordSyncKey = (key: string): string => {
  return crypto.createHash('SHA1').update(key).digest('hex');
};

/** Identifies the account a client is syncing for, must match the hash the client sends (see `SyncV2AccountHashSchema`) */
export const hashSyncAccountId = (userId: string): string => {
  return crypto.createHash('sha256').update(userId).digest('hex');
};

const selectSyncRecord = () =>
  prisma.orm.public.UserSyncData.select('key', 'hashedKey', 'entity', 'orgId', 'data', 'createdAt', 'updatedAt', 'deletedAt');

export const findByKeys = async ({ hashedKeys, userId }: { userId: string; hashedKeys: string[] }) => {
  hashedKeys = hashedKeys.filter(Boolean);
  return await selectSyncRecord()
    .where({ userId })
    .where((record) => record.hashedKey.in(hashedKeys))
    .orderBy([(record) => record.updatedAt.asc(), (record) => record.id.asc()])
    .all()
    .then((records): PullResponse => {
      return {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        records: records as any,
        hasMore: false,
        updatedAt: records.length > 0 ? records[records.length - 1].updatedAt : new Date(),
        lastKey: records[records.length - 1]?.key || null,
      };
    });
};

export const findByIds = async ({ ids, userId }: { userId: string; ids: string[] }) => {
  return await selectSyncRecord()
    .where({ userId })
    .where((record) => record.id.in(ids))
    .orderBy([(record) => record.updatedAt.asc(), (record) => record.id.asc()])
    .all()
    .then((records): PullResponse => {
      return {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        records: records as any,
        hasMore: false,
        updatedAt: records.length > 0 ? records[records.length - 1].updatedAt : new Date(),
        lastKey: records[records.length - 1]?.key || null,
      };
    });
};

export const findByUpdatedAt = async ({
  userId,
  updatedAt,
  lastKey,
  limit,
}: {
  userId: string;
  /**
   * The date to start looking for changes from (exclusive)
   */
  updatedAt: Maybe<Date>;
  /**
   * For pagination, if there are potentially more records, this is the key of the last record of the previous page
   */
  lastKey: Maybe<string>;
  limit: Maybe<number>;
}): Promise<PullResponse> => {
  limit = clamp(limit || MAX_PULL, MIN_PULL, MAX_PULL);

  const records = await selectSyncRecord()
    .where({ userId })
    // (updatedAt, key) is a keyset cursor: resume strictly after the last record of the previous page.
    // The key tie-breaker only applies within the cursor's timestamp - applying it to every row would
    // drop newer records whose key happens to sort before the previous page's last key.
    .with(
      (query) =>
        updatedAt &&
        query.where((record) =>
          isNil(lastKey)
            ? record.updatedAt.gt(updatedAt)
            : or(record.updatedAt.gt(updatedAt), and(record.updatedAt.eq(updatedAt), record.key.gt(lastKey))),
        ),
    )
    // updatedAt and key must match the cursor so no record can fall between pages. id only gives a stable
    // order to rows that share a key, which clients collapse into a single record by key anyway.
    .orderBy([(record) => record.updatedAt.asc(), (record) => record.key.asc(), (record) => record.id.asc()])
    .limit(limit)
    .all();

  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    records: records as any,
    hasMore: records.length === limit,
    updatedAt: records.length > 0 ? records[records.length - 1].updatedAt : updatedAt || new Date(),
    lastKey: records[records.length - 1]?.key ?? null,
  };
};

/**
 * Response to a v1 push: the pushed records plus one page of the records modified since `updatedAt`.
 *
 * v1 clients ignore `hasMore` here and store the returned `updatedAt` as their cursor, without a `lastKey`.
 * When a push is split over several requests only the last response's cursor is kept. The cursor must therefore
 * never be later than a record this response leaves out, so that the client's next sync picks it up.
 */
const findPushedAndModifiedRecords = async ({
  ids,
  userId,
  updatedAt,
  includeAllIfUpdatedAtNull,
}: {
  userId: string;
  ids: string[];
  updatedAt: Maybe<Date>;
  /** If there is no `updatedAt`, start from the user's first record instead of returning only the pushed records */
  includeAllIfUpdatedAtNull: boolean;
}): Promise<PullResponse> => {
  // Read before the page: if a pushed record is changed again in between, the page has the newer version
  const pushed = await findByIds({ userId, ids });

  if (!updatedAt && !includeAllIfUpdatedAtNull) {
    return { ...pushed, updatedAt: SYNC_CURSOR_START, lastKey: null };
  }

  const page = await findByUpdatedAt({ userId, updatedAt, lastKey: null, limit: MAX_PULL });
  const pageHashedKeys = new Set(page.records.map(({ hashedKey }) => hashedKey));

  return {
    records: [...pushed.records.filter(({ hashedKey }) => !pageHashedKeys.has(hashedKey)), ...page.records],
    hasMore: page.hasMore,
    // The page can end partway through records sharing one timestamp, so resume just before that timestamp. A
    // request writes at most MAX_SYNC records with one timestamp, well under a page, so this still advances.
    updatedAt: page.hasMore ? subMilliseconds(page.updatedAt, 1) : page.updatedAt,
    lastKey: null,
  };
};

export const syncRecordChanges = async ({
  userId,
  records,
  updatedAt,
  includeAllIfUpdatedAtNull,
}: {
  updatedAt: Maybe<Date>;
  userId: string;
  records: Array<SyncRecordOperation>;
  includeAllIfUpdatedAtNull: boolean;
}): Promise<{ response: PullResponse; changedHashedKeys: string[] }> => {
  if (records.length > MAX_SYNC) {
    throw new Error(`Cannot sync more than ${MAX_SYNC} records at a time`);
  }

  // record.key / record.hashedKey are attacker-controlled, so build these lookup maps on a
  // null-prototype object. A key of `__proto__`/`constructor`/`toString` on a normal object
  // would resolve to an inherited member and misroute a create into an update with an undefined
  // id, aborting the transaction (500 + self-scoped data loss).
  const recordsByHashedKey = Object.keys(groupByFlat(records, 'hashedKey', Object.create(null))).filter(Boolean);

  const recordIds: string[] = [];
  /** Records this push wrote, as opposed to those the server already had a newer version of */
  const changedHashedKeys: string[] = [];

  await prisma.transaction(async (tx) => {
    // Serialize this user's writers before reading, so the routing below cannot be invalidated by a
    // concurrent push between the lookup and the writes.
    await lockUserSyncState(tx, userId);
    // Taken once the lock is held so `updatedAt`, the pull cursor of v1 clients, follows the order the writes commit in
    const now = new Date();

    const existingRecordsById = groupByFlat(
      await tx.orm.public.UserSyncData.where({ userId })
        .where((record) => record.hashedKey.in(recordsByHashedKey))
        .select('id', 'key', 'updatedAt', 'clientUpdatedAt', 'deletedAt')
        .all(),
      'key',
      Object.create(null),
    );

    /**
     * Handle record processing
     */
    const { ignoredRecordIds, recordsToCreate, recordsToDelete, recordsToUpdate } = records.reduce(
      (acc, record) => {
        const existingRecord = existingRecordsById[record.key];

        switch (record.type) {
          case 'create': {
            if (existingRecord?.deletedAt) {
              // Since we re-use keys, we need to un-delete this record if it is newer
              if (isAfter(record.createdAt, existingRecord.deletedAt)) {
                acc.recordsToUpdate.push({ id: existingRecord.id, record });
                break;
              }
              // ignore - already exists and is deleted
              acc.ignoredRecordIds.push({ id: existingRecord.id });
              break;
            }
            if (existingRecord && isAfter(getSyncClientEditTime(existingRecord), record.updatedAt)) {
              // Server has a newer record - ignore update
              acc.ignoredRecordIds.push({ id: existingRecord.id });
              break;
            }
            if (existingRecord) {
              // browser sent a created, but we already have the record - update it
              acc.recordsToUpdate.push({ id: existingRecord.id, record });
              break;
            }
            acc.recordsToCreate.push(record);
            break;
          }
          case 'update': {
            if (!existingRecord) {
              acc.recordsToCreate.push(record);
              break;
            }
            if (isAfter(getSyncClientEditTime(existingRecord), record.updatedAt)) {
              // Server has a newer record - ignore update
              acc.ignoredRecordIds.push({ id: existingRecord.id });
              break;
            }
            if (existingRecord.deletedAt && isAfter(existingRecord.deletedAt, record.updatedAt)) {
              // Server record deleted after update, ignore
              acc.ignoredRecordIds.push({ id: existingRecord.id });
              break;
            }
            acc.recordsToUpdate.push({ id: existingRecord.id, record });
            break;
          }
          case 'delete': {
            if (!existingRecord) {
              // server does not know about record, ignore - we cannot put in ignored list since we don't have an id
              break;
            }
            if (existingRecord.deletedAt && isAfter(existingRecord.deletedAt, record.deletedAt)) {
              // Server record deleted after browser deleted, ignore
              acc.ignoredRecordIds.push({ id: existingRecord.id });
              break;
            }
            acc.recordsToDelete.push({ id: existingRecord.id, record });
            break;
          }
        }
        return acc;
      },
      {
        ignoredRecordIds: [] as Array<{ id: string }>,
        recordsToCreate: [] as Array<SyncRecordOperationCreateUpdate>,
        recordsToUpdate: [] as Array<{ id: string; record: SyncRecordOperationCreateUpdate }>,
        recordsToUnDelete: [] as Array<{ id: string; record: SyncRecordOperationCreateUpdate }>,
        recordsToDelete: [] as Array<{ id: string; record: SyncRecordOperationDelete }>,
      },
    );

    recordIds.push(...[...ignoredRecordIds, ...recordsToUpdate, ...recordsToDelete].map(({ id }) => id));
    changedHashedKeys.push(
      ...[...recordsToCreate, ...[...recordsToUpdate, ...recordsToDelete].map(({ record }) => record)].map(({ hashedKey }) => hashedKey),
    );

    if (recordsToCreate.length > 0) {
      // INSERT ... ON CONFLICT DO UPDATE keeps this idempotent: an API instance still running the
      // previous build does not take the per-user lock, so it can create the same row concurrently.
      // The conflict path treats the second insert as an update of the now-existing row instead of
      // bubbling P2002 to the client.
      const rows = recordsToCreate.map((record) => ({
        orgId: record.orgId || null,
        key: record.key,
        hashedKey: record.hashedKey,
        entity: record.entity,
        data: record.data,
        clientUpdatedAt: clampSyncClientTime(record.updatedAt, now),
      }));
      const nowValue = param(now, { codecId: 'pg/timestamp-date@1' });
      // The rows travel as one JSON parameter, so this stays a single statement for any number of records
      const inserted = await tx.query(
        tx.raw.sql`
          INSERT INTO user_sync_data (
            "userId", "orgId", "key", "hashedKey", "entity", "data",
            "clientUpdatedAt", "createdAt", "updatedAt", "deletedAt"
          )
          SELECT
            ${userId}::uuid, "orgId", "key", "hashedKey", "entity", "data",
            "clientUpdatedAt", ${nowValue}::timestamp, ${nowValue}::timestamp, NULL
          FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS record(
            "orgId" text, "key" text, "hashedKey" text, "entity" text, "data" jsonb, "clientUpdatedAt" timestamp
          )
          ON CONFLICT ("userId", "hashedKey") DO UPDATE
            SET "data" = EXCLUDED."data",
                "clientUpdatedAt" = EXCLUDED."clientUpdatedAt",
                "updatedAt" = EXCLUDED."updatedAt",
                "deletedAt" = NULL
          RETURNING "id"::text AS id
        `
          .returnsRow({ id: 'pg/text@1' })
          .build(),
      );
      for (const { id } of inserted) {
        recordIds.push(id);
      }
    }
    if (recordsToDelete.length > 0) {
      // A tombstone only needs its key - drop the payload so deleted history does not linger server-side
      await tx.orm.public.UserSyncData.where({ userId })
        .where((row) => row.id.in(recordsToDelete.map(({ id }) => id)))
        .updateAndCount({ deletedAt: now, clientUpdatedAt: now, data: {} });
    }
    for (const { id, record } of recordsToUpdate) {
      requireRow(
        await tx.orm.public.UserSyncData.where({ userId, id })
          .select('id')
          .updateFirst({
            data: record.data as Models.public_UserSyncData['data'],
            clientUpdatedAt: clampSyncClientTime(record.updatedAt, now),
            updatedAt: now,
            deletedAt: null, // in case there is an un-delete
          }),
      );
    }
  });

  return {
    response: await findPushedAndModifiedRecords({ userId, ids: recordIds, updatedAt, includeAllIfUpdatedAtNull }),
    changedHashedKeys,
  };
};

/**
 * ---------------------------------------------------------------------------------------------
 * Sync protocol v2
 * ---------------------------------------------------------------------------------------------
 */

/**
 * Take the user's `user_sync_state` row lock for the rest of the transaction (creating the row if
 * needed). Every writer of `user_sync_data` ends up holding this lock - the revision trigger takes it
 * on the first written row - so taking it up front means the rows read afterwards cannot change
 * underneath us, and revisions are committed in the order they were assigned.
 */
async function lockUserSyncState(tx: TransactionClient, userId: string) {
  await tx.execute(
    tx.raw.sql`
      INSERT INTO user_sync_state ("userId", "revision")
      VALUES (${userId}::uuid, 0)
      ON CONFLICT ("userId") DO UPDATE SET "revision" = user_sync_state."revision"
    `
      .affectedCount()
      .build(),
  );
}

export type ParsedSyncOp = { valid: true; op: SyncV2Op } | { valid: false; message: string };

/**
 * Validate each op on its own. A bad op (oversized, malformed, unknown entity) or a key repeated
 * within the request is reported as invalid rather than failing the whole batch, which would block
 * every later change from that device.
 */
export function parseSyncOps(rawOps: unknown[]): ParsedSyncOp[] {
  const seenKeys = new Set<string>();
  return rawOps.map((rawOp): ParsedSyncOp => {
    const result = SyncV2OpSchema.safeParse(rawOp);
    if (!result.success) {
      return { valid: false, message: result.error.issues.map(({ message }) => message).join('; ') || 'Invalid sync operation' };
    }
    if (seenKeys.has(result.data.key)) {
      return { valid: false, message: 'Sync record key is repeated in the request' };
    }
    seenKeys.add(result.data.key);
    return { valid: true, op: result.data };
  });
}

const SYNC_V2_FIELDS = ['key', 'entity', 'orgId', 'data', 'revision', 'clientUpdatedAt', 'deletedAt'] as const;

type SyncV2Row = Pick<Scalars<Models.public_UserSyncData>, (typeof SYNC_V2_FIELDS)[number]>;

function toSyncV2Record({ key, entity, orgId, data, revision, clientUpdatedAt, deletedAt }: SyncV2Row): SyncV2Record {
  return {
    key,
    entity,
    orgId,
    data: deletedAt ? {} : (data as Record<string, unknown>),
    revision: Number(revision),
    clientUpdatedAt,
    deleted: !!deletedAt,
  };
}

/** The user's current sync revision - the highest revision any of their records has been given */
export async function getUserRevision(userId: string, client: DbExecutor = prisma) {
  const state = await client.orm.public.UserSyncState.where({ userId }).select('revision').first();
  return Number(state?.revision ?? 0);
}

/**
 * Records changed after `cursor`, up to and including `maxRevision`.
 *
 * `maxRevision` must be a committed value of the user's counter read BEFORE this query: writers are
 * serialized per user, so every revision at or below a committed counter value is itself committed
 * and nothing can later appear behind the cursor we hand back.
 */
async function findChanges(
  client: DbExecutor,
  { userId, cursor, maxRevision, limit }: { userId: string; cursor: number; maxRevision: number; limit: number },
) {
  const rows = await client.orm.public.UserSyncData.where({ userId })
    .where((record) => record.revision.gt(BigInt(cursor)))
    .where((record) => record.revision.lte(BigInt(maxRevision)))
    .select(...SYNC_V2_FIELDS)
    .orderBy((record) => record.revision.asc())
    .limit(limit + 1)
    .all();
  const hasMore = rows.length > limit;
  const changes = (hasMore ? rows.slice(0, limit) : rows).map(toSyncV2Record);
  return { changes, hasMore };
}

export async function pullV2({
  userId,
  cursor,
  limit,
}: {
  userId: string;
  cursor: Maybe<number>;
  limit: Maybe<number>;
}): Promise<SyncV2Response> {
  cursor = cursor ?? 0;
  limit = clamp(limit || MAX_SYNC_V2_PULL, MIN_PULL, MAX_SYNC_V2_PULL);
  const maxRevision = await getUserRevision(userId);
  if (cursor > maxRevision) {
    return { results: [], changes: [], cursor: maxRevision, hasMore: false, resetRequired: true };
  }
  const { changes, hasMore } = await findChanges(prisma, { userId, cursor, maxRevision, limit });
  return {
    results: [],
    changes,
    cursor: hasMore ? changes[changes.length - 1].revision : maxRevision,
    hasMore,
    resetRequired: false,
  };
}

/**
 * Apply a batch of client changes and return what other clients changed since `cursor`.
 */
export async function syncV2({
  userId,
  cursor,
  ops: rawOps,
  limit,
}: {
  userId: string;
  cursor: Maybe<number>;
  ops: unknown[];
  limit?: Maybe<number>;
}): Promise<SyncV2Response> {
  if (rawOps.length > MAX_SYNC) {
    throw new Error(`Cannot sync more than ${MAX_SYNC} records at a time`);
  }
  const requestCursor = cursor ?? 0;
  const pageSize = clamp(limit || MAX_SYNC_V2_PULL, MIN_PULL, MAX_SYNC_V2_PULL);
  const parsedOps = parseSyncOps(rawOps);

  return await prisma.transaction(async (tx): Promise<SyncV2Response> => {
    await lockUserSyncState(tx, userId);
    // Taken once the lock is held so `updatedAt`, the pull cursor of v1 clients, follows the order the writes commit in
    const now = new Date();
    const revisionBeforeWrites = await getUserRevision(userId, tx);

    if (requestCursor > revisionBeforeWrites) {
      return { results: [], changes: [], cursor: revisionBeforeWrites, hasMore: false, resetRequired: true };
    }

    const validOps = parsedOps.flatMap((parsedOp) => (parsedOp.valid ? [parsedOp.op] : []));
    const hashedKeyByKey = new Map(validOps.map(({ key }) => [key, hashRecordSyncKey(key)]));

    // Rows are matched on hashedKey - the column the unique index is on - never on `key`: the original
    // protocol stored a client-supplied hash, so a row's key and hash are not guaranteed to agree.
    const existingByHashedKey = new Map<string, ExistingSyncRow>();
    if (validOps.length > 0) {
      const existingRows = await tx.orm.public.UserSyncData.where({ userId })
        .where((record) => record.hashedKey.in(Array.from(hashedKeyByKey.values())))
        .select('key', 'hashedKey', 'revision', 'clientUpdatedAt', 'updatedAt', 'deletedAt')
        .all();
      for (const row of existingRows) {
        existingByHashedKey.set(row.hashedKey, { ...row, revision: Number(row.revision) });
      }
    }

    const decisions = parsedOps.map((parsedOp) =>
      parsedOp.valid ? resolveSyncOp(parsedOp.op, existingByHashedKey.get(hashedKeyByKey.get(parsedOp.op.key) as string), now) : null,
    );

    const revisionByHashedKey = new Map<string, number>();
    const rowsToWrite = parsedOps.flatMap((parsedOp, i) => {
      const decision = decisions[i];
      if (!parsedOp.valid || decision?.action !== 'write') {
        return [];
      }
      const { op } = parsedOp;
      const isDelete = op.type === 'delete';
      return [
        {
          orgId: isDelete ? null : op.orgId || null,
          key: op.key,
          hashedKey: hashedKeyByKey.get(op.key),
          entity: op.entity,
          data: isDelete ? {} : op.data,
          clientUpdatedAt: decision.clientUpdatedAt,
          deletedAt: isDelete ? now : null,
        },
      ];
    });

    if (rowsToWrite.length > 0) {
      const nowValue = param(now, { codecId: 'pg/timestamp-date@1' });
      // Deletes are written as tombstones (payload dropped, org kept) so other clients learn about them
      const writtenRows = await tx.query(
        tx.raw.sql`
          INSERT INTO user_sync_data (
            "userId", "orgId", "key", "hashedKey", "entity", "data",
            "clientUpdatedAt", "createdAt", "updatedAt", "deletedAt"
          )
          SELECT
            ${userId}::uuid, "orgId", "key", "hashedKey", "entity", "data",
            "clientUpdatedAt", ${nowValue}::timestamp, ${nowValue}::timestamp, "deletedAt"
          FROM jsonb_to_recordset(${JSON.stringify(rowsToWrite)}::jsonb) AS record(
            "orgId" text, "key" text, "hashedKey" text, "entity" text, "data" jsonb,
            "clientUpdatedAt" timestamp, "deletedAt" timestamp
          )
          ON CONFLICT ("userId", "hashedKey") DO UPDATE
            SET "key" = EXCLUDED."key",
                "data" = EXCLUDED."data",
                "entity" = EXCLUDED."entity",
                "orgId" = CASE WHEN EXCLUDED."deletedAt" IS NULL THEN EXCLUDED."orgId" ELSE user_sync_data."orgId" END,
                "clientUpdatedAt" = EXCLUDED."clientUpdatedAt",
                "updatedAt" = EXCLUDED."updatedAt",
                "deletedAt" = EXCLUDED."deletedAt"
          RETURNING "hashedKey", "revision"
        `
          .returnsRow({ hashedKey: 'pg/text@1', revision: 'pg/int8@1' })
          .build(),
      );
      for (const { hashedKey, revision } of writtenRows) {
        // char(40) comes back as stored; hashes are always exactly 40 characters so no padding applies
        revisionByHashedKey.set(hashedKey, Number(revision));
      }
    }

    const rejectedKeys = parsedOps.flatMap((parsedOp, i) => (parsedOp.valid && decisions[i]?.action === 'reject' ? [parsedOp.op.key] : []));
    const rejectedRecordByHashedKey = new Map<string, SyncV2Record>();
    if (rejectedKeys.length > 0) {
      const rejectedRows = await tx.orm.public.UserSyncData.where({ userId })
        .where((record) => record.hashedKey.in(rejectedKeys.map((key) => hashedKeyByKey.get(key) as string)))
        .select(...SYNC_V2_FIELDS, 'hashedKey')
        .all();
      for (const row of rejectedRows) {
        // Report the row under the key the client asked about so it applies to the right local record
        rejectedRecordByHashedKey.set(row.hashedKey, toSyncV2Record(row));
      }
    }

    const results = parsedOps.map((parsedOp, i): SyncV2OpResult => {
      const decision = decisions[i];
      if (!parsedOp.valid || !decision) {
        return { status: 'invalid', message: parsedOp.valid ? 'Invalid sync operation' : parsedOp.message };
      }
      const { key } = parsedOp.op;
      if (decision.action === 'noop') {
        return { status: 'accepted', revision: decision.revision };
      }
      if (decision.action === 'reject') {
        return {
          status: 'rejected',
          record: { ...(rejectedRecordByHashedKey.get(hashedKeyByKey.get(key) as string) as SyncV2Record), key },
        };
      }
      return { status: 'accepted', revision: revisionByHashedKey.get(hashedKeyByKey.get(key) as string) as number };
    });

    // Only other clients' changes: everything this request wrote has a revision above revisionBeforeWrites
    const { changes, hasMore } = await findChanges(tx, {
      userId,
      cursor: requestCursor,
      maxRevision: revisionBeforeWrites,
      limit: pageSize,
    });

    return {
      results,
      changes,
      // With more pages to fetch the client continues from the last row it was given (and will be
      // handed its own writes again, which it recognizes by revision). Otherwise it is fully caught up.
      cursor: hasMore ? changes[changes.length - 1].revision : await getUserRevision(userId, tx),
      hasMore,
      resetRequired: false,
    };
  });
}
