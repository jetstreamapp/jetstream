import { DbClient } from '@jetstream/prisma';
import { addDays, startOfDay } from 'date-fns';
import { logger } from '../config/logger.config';

/** How long a delete marker is kept so that every device gets to hear about the delete */
export const TOMBSTONE_RETENTION_DAYS = 365;
export const EXCESS_THRESHOLD = 750;
/**
 * Any records over this amount will get purged regardless of age (favorited query history is always kept)
 */
export const EXTREME_EXCESS_THRESHOLD = 2500;
export const OLDER_THAN_THRESHOLD = 90;
/**
 * Entities the user names and curates by hand rather than ones that pile up through use, so age alone never
 * prunes them. The client caps how many a user can keep, but the server does not, so the extreme-excess cap
 * still applies as a backstop. Their tombstones still expire as usual.
 */
export const AGE_PRUNE_EXEMPT_ENTITIES = ['selection_set'];

/**
 * Records within a (userId, entity) group that are eligible for deletion.
 * Favorited query history is never deleted.
 */
function deletableRecords(prisma: DbClient, userId: string, entity: string) {
  const liveRecords = prisma.orm.public.UserSyncData.where({ userId, entity, deletedAt: null });
  if (entity !== 'query_history') {
    return liveRecords;
  }
  return liveRecords.where((record, { fns }) => fns.raw`${record.data} -> 'isFavorite' = 'false'::jsonb`.returns('pg/bool@1'));
}

export async function cleanUpUserSyncHistory(prisma: DbClient) {
  const now = startOfDay(new Date());
  const olderThanThreshold = addDays(now, OLDER_THAN_THRESHOLD * -1);

  // Tombstones (deletedAt set) hold no payload and are how other devices learn about a delete, so they
  // are kept far longer than any device is realistically offline. A device that comes back after even
  // longer simply keeps its own copy of those records - nothing else is affected.
  const deletedTombstoneCount = await prisma.orm.public.UserSyncData.where((record) =>
    record.deletedAt.lte(addDays(now, TOMBSTONE_RETENTION_DAYS * -1)),
  ).deleteAndCount();
  logger.info(`Deleted ${deletedTombstoneCount} records with deletedAt older than ${TOMBSTONE_RETENTION_DAYS} days`);

  // For each (userId, entity) group with more than 750 live records, remove older records (updated
  // more than 90 days ago). For 'query_history', only records where data.isFavorite is false.
  const groups = await prisma.orm.public.UserSyncData.where({ deletedAt: null })
    .groupBy('userId', 'entity')
    .having((having) => having.count().gt(EXCESS_THRESHOLD))
    .aggregate((aggregate) => ({ total: aggregate.count() }));

  const results: {
    userId: string;
    entity: string;
    excess: number;
    deletedCount: number;
  }[] = [];

  for (const { userId, entity, total } of groups) {
    /**
     * If user has a ton of records within the normal time-period threshold, purge stuff regardless
     */
    if (total > EXTREME_EXCESS_THRESHOLD) {
      const excess = total - EXTREME_EXCESS_THRESHOLD;

      // Get the excess oldest records matching criteria
      const recordsToDelete = await deletableRecords(prisma, userId, entity)
        .orderBy((record) => record.updatedAt.asc())
        .limit(excess)
        .select('id')
        .all();

      if (recordsToDelete.length > 0) {
        const ids = recordsToDelete.map(({ id }) => id);
        // Re-apply the filter so a record favorited between the select and the delete survives
        const deletedCount = await deletableRecords(prisma, userId, entity)
          .where((record) => record.id.in(ids))
          .deleteAndCount();
        logger.info(`Deleted ${deletedCount} records for user ${userId} on entity ${entity}`);
        results.push({ userId, entity, excess, deletedCount });
      } else {
        results.push({ userId, entity, excess, deletedCount: 0 });
      }
      continue;
    }

    if (total > EXCESS_THRESHOLD && !AGE_PRUNE_EXEMPT_ENTITIES.includes(entity)) {
      const excess = total - EXCESS_THRESHOLD;

      // Get the excess oldest records matching criteria
      const recordsToDelete = await deletableRecords(prisma, userId, entity)
        .where((record) => record.updatedAt.lte(olderThanThreshold))
        .orderBy((record) => record.updatedAt.asc())
        .limit(excess)
        .select('id')
        .all();

      if (recordsToDelete.length > 0) {
        const ids = recordsToDelete.map(({ id }) => id);
        const deletedCount = await deletableRecords(prisma, userId, entity)
          .where((record) => record.updatedAt.lte(olderThanThreshold))
          .where((record) => record.id.in(ids))
          .deleteAndCount();
        logger.info(`Deleted ${deletedCount} records for user ${userId} on entity ${entity}`);
        results.push({ userId, entity, excess, deletedCount });
      } else {
        results.push({ userId, entity, excess, deletedCount: 0 });
      }
    }
  }

  return { deletedRecordResults: deletedTombstoneCount, userResults: results };
}
