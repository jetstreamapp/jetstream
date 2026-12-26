import { PrismaClient } from '@jetstream/prisma';
import { PrismaPg } from '@prisma/adapter-pg';
import { addDays } from 'date-fns';
import * as dotenv from 'dotenv';
import { createHash, randomUUID } from 'node:crypto';
import {
  cleanUpUserSyncHistory,
  EXCESS_THRESHOLD,
  EXTREME_EXCESS_THRESHOLD,
  OLDER_THAN_THRESHOLD,
  TOMBSTONE_RETENTION_DAYS,
} from '../utils/clean-up-user-sync-history.utils';

dotenv.config();

const TEST_PREFIX = 'cleanup-sync-test';

const hashRecordSyncKey = (key: string): string => {
  return createHash('SHA1').update(key).digest('hex');
};

// Ensure this runs against a test database
const adapter = new PrismaPg({
  connectionString: process.env.PRISMA_TEST_DB_URI || 'postgres://postgres:postgres@postgres:5432/testdb',
});
export const prisma = new PrismaClient({ adapter });

export function generateSyncRecords({
  entity,
  count,
  userId,
  orgId,
  isFavorite,
  updatedAt,
  deletedAt,
}: {
  entity: 'query_history' | 'load_saved_mapping' | 'selection_set';
  count: number;
  userId: string;
  orgId: string;
  isFavorite?: boolean;
  updatedAt: Date;
  deletedAt: Date | null;
}) {
  const createdAt = addDays(new Date(), -30);
  return Array.from({ length: count }, () => {
    const key = `qh_${orgId}:SELECTIdFROMAccount${randomUUID()}`;
    const hashedKey = hashRecordSyncKey(key);
    return {
      id: randomUUID(),
      userId,
      orgId,
      key,
      hashedKey,
      entity,
      data: {
        key,
        isFavorite,
      },
      createdAt,
      updatedAt,
      deletedAt,
    };
  });
}

// Every test inserts and deletes thousands of rows in a real database, which regularly takes several seconds
// on a shared CI runner, so the 5s default test timeout is too tight.
const DB_TEST_TIMEOUT_MS = 30_000;

describe('UserSyncData Cleanup Integration Test', { timeout: DB_TEST_TIMEOUT_MS }, () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    // Clean up only test-specific records
    await prisma.user.deleteMany({
      where: {
        email: { contains: TEST_PREFIX },
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    // await prisma.user.deleteMany({});
  });

  it('should only delete soft-deleted records (tombstones) past the retention period', async () => {
    const userId = randomUUID();
    const orgId = randomUUID();

    await prisma.user.create({
      data: { id: userId, email: `${TEST_PREFIX}-${userId}@test.com`, name: userId },
    });

    const syncRecordsBeforeThreshold = generateSyncRecords({
      entity: 'query_history',
      count: 200,
      userId,
      orgId,
      isFavorite: false,
      updatedAt: new Date(),
      deletedAt: addDays(new Date(), (TOMBSTONE_RETENTION_DAYS - 1) * -1),
    });

    const syncRecordsAfterThreshold = generateSyncRecords({
      entity: 'query_history',
      count: 750,
      userId,
      orgId,
      isFavorite: false,
      updatedAt: new Date(),
      deletedAt: addDays(new Date(), (TOMBSTONE_RETENTION_DAYS + 1) * -1),
    });

    const { count } = await prisma.userSyncData.createMany({
      data: [...syncRecordsBeforeThreshold, ...syncRecordsAfterThreshold],
    });
    let dbCount = await prisma.userSyncData.count();
    // ensure insert worked correctly
    expect(count).toEqual(200 + 750);
    expect(count).toEqual(dbCount);

    await cleanUpUserSyncHistory(prisma);

    // only tombstones past the retention period are removed
    dbCount = await prisma.userSyncData.count();
    expect(dbCount).toEqual(200);
  });

  it('should not delete records below threshold', async () => {
    const userId = randomUUID();
    const orgId = randomUUID();

    await prisma.user.create({
      data: { id: userId, email: `${TEST_PREFIX}-${userId}@test.com`, name: userId },
    });

    const syncRecords = generateSyncRecords({
      entity: 'query_history',
      count: 150,
      userId,
      orgId,
      isFavorite: false,
      updatedAt: new Date(),
      deletedAt: null,
    });

    const { count } = await prisma.userSyncData.createMany({
      data: syncRecords,
    });
    let dbCount = await prisma.userSyncData.count();
    // ensure insert worked correctly
    expect(count).toEqual(150);
    expect(count).toEqual(dbCount);

    await cleanUpUserSyncHistory(prisma);

    // nothing should have been deleted
    dbCount = await prisma.userSyncData.count();
    expect(count).toEqual(150);
    expect(count).toEqual(dbCount);
  });

  it('Should not delete records beyond threshold if records are newer than OLDER_THAN_THRESHOLD and count is within EXTREME_EXCESS_THRESHOLD', async () => {
    const userId = randomUUID();
    const orgId = randomUUID();

    await prisma.user.create({
      data: { id: userId, email: `${TEST_PREFIX}-${userId}@test.com`, name: userId },
    });

    const recordCount = EXCESS_THRESHOLD + EXCESS_THRESHOLD;

    const syncRecordsBeforeThreshold = generateSyncRecords({
      entity: 'query_history',
      count: recordCount,
      userId,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), Math.floor(Math.random() * OLDER_THAN_THRESHOLD) * -1),
      deletedAt: null,
    });

    const { count } = await prisma.userSyncData.createMany({
      data: syncRecordsBeforeThreshold,
    });
    let dbCount = await prisma.userSyncData.count();
    // ensure insert worked correctly
    expect(count).toEqual(recordCount);
    expect(count).toEqual(dbCount);

    await cleanUpUserSyncHistory(prisma);

    // no records should have been deleted
    dbCount = await prisma.userSyncData.count();
    expect(dbCount).toEqual(recordCount);
  });

  it('Should delete records beyond threshold if older than OLDER_THAN_THRESHOLD', async () => {
    const userId = randomUUID();
    const orgId = randomUUID();

    await prisma.user.create({
      data: { id: userId, email: `${TEST_PREFIX}-${userId}@test.com`, name: userId },
    });

    const syncRecordsBeforeThreshold = generateSyncRecords({
      entity: 'query_history',
      count: EXCESS_THRESHOLD,
      userId,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), Math.floor(Math.random() * OLDER_THAN_THRESHOLD) * -1),
      deletedAt: null,
    });

    const syncRecordsAfterThreshold = generateSyncRecords({
      entity: 'query_history',
      count: 1234,
      userId,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), (Math.floor(Math.random() * OLDER_THAN_THRESHOLD) + OLDER_THAN_THRESHOLD + 1) * -1),
      deletedAt: null,
    });

    const { count } = await prisma.userSyncData.createMany({
      data: [...syncRecordsBeforeThreshold, ...syncRecordsAfterThreshold],
    });
    let dbCount = await prisma.userSyncData.count();
    // ensure insert worked correctly
    expect(count).toEqual(EXCESS_THRESHOLD + 1234);
    expect(count).toEqual(dbCount);

    await cleanUpUserSyncHistory(prisma);

    // All excess records should have been deleted
    dbCount = await prisma.userSyncData.count();
    expect(dbCount).toEqual(EXCESS_THRESHOLD);
  });

  it('Should not delete favorites if under extreme threshold', async () => {
    const userId = randomUUID();
    const orgId = randomUUID();

    await prisma.user.create({
      data: { id: userId, email: `${TEST_PREFIX}-${userId}@test.com`, name: userId },
    });

    const syncRecordsBeforeThreshold = generateSyncRecords({
      entity: 'query_history',
      count: EXCESS_THRESHOLD,
      userId,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), Math.floor(Math.random() * OLDER_THAN_THRESHOLD) * -1),
      deletedAt: null,
    });

    const syncRecordsIsFavoriteAfterThreshold = generateSyncRecords({
      entity: 'query_history',
      count: 123,
      userId,
      orgId,
      isFavorite: true,
      updatedAt: addDays(new Date(), (Math.floor(Math.random() * OLDER_THAN_THRESHOLD) + OLDER_THAN_THRESHOLD + 1) * -1),
      deletedAt: null,
    });

    const syncRecordsAfterThreshold = generateSyncRecords({
      entity: 'query_history',
      count: 456,
      userId,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), (Math.floor(Math.random() * OLDER_THAN_THRESHOLD) + OLDER_THAN_THRESHOLD + 1) * -1),
      deletedAt: null,
    });

    const { count } = await prisma.userSyncData.createMany({
      data: [...syncRecordsBeforeThreshold, ...syncRecordsIsFavoriteAfterThreshold, ...syncRecordsAfterThreshold],
    });
    let dbCount = await prisma.userSyncData.count();
    // ensure insert worked correctly
    expect(count).toEqual(EXCESS_THRESHOLD + 123 + 456);
    expect(count).toEqual(dbCount);

    await cleanUpUserSyncHistory(prisma);

    // All excess records should have been deleted
    dbCount = await prisma.userSyncData.count();
    expect(dbCount).toEqual(EXCESS_THRESHOLD + 123);
  });

  it('Should delete EXTREME_EXCESS_PURGE_COUNT if records are beyond EXTREME_EXCESS_THRESHOLD and not yet beyond OLDER_THAN_THRESHOLD', async () => {
    const userId = randomUUID();
    const orgId = randomUUID();

    await prisma.user.create({
      data: { id: userId, email: `${TEST_PREFIX}-${userId}@test.com`, name: userId },
    });

    const syncRecordsBeforeThreshold = generateSyncRecords({
      entity: 'query_history',
      count: EXCESS_THRESHOLD,
      userId,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), Math.floor(Math.random() * OLDER_THAN_THRESHOLD) * -1),
      deletedAt: null,
    });

    const syncRecordsBeforeThresholdButExcess = generateSyncRecords({
      entity: 'query_history',
      count: EXTREME_EXCESS_THRESHOLD,
      userId,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), Math.floor(Math.random() * OLDER_THAN_THRESHOLD) * -1),
      deletedAt: null,
    });

    const totalRecordCount = EXCESS_THRESHOLD + EXTREME_EXCESS_THRESHOLD;

    const { count } = await prisma.userSyncData.createMany({
      data: [...syncRecordsBeforeThreshold, ...syncRecordsBeforeThresholdButExcess],
    });
    let dbCount = await prisma.userSyncData.count();
    // ensure insert worked correctly
    expect(count).toEqual(totalRecordCount);
    expect(count).toEqual(dbCount);

    await cleanUpUserSyncHistory(prisma);

    // All excess records should have been deleted
    dbCount = await prisma.userSyncData.count();
    expect(dbCount).toEqual(EXTREME_EXCESS_THRESHOLD);
  });

  it('Should not delete favorites when records are beyond EXTREME_EXCESS_THRESHOLD', async () => {
    const userId = randomUUID();
    const orgId = randomUUID();

    await prisma.user.create({
      data: { id: userId, email: `${TEST_PREFIX}-${userId}@test.com`, name: userId },
    });

    const favoriteCount = 200;
    const nonFavoriteCount = EXTREME_EXCESS_THRESHOLD + 300;

    // Favorites are the oldest records, so they would be first in line without the favorite filter
    const oldFavorites = generateSyncRecords({
      entity: 'query_history',
      count: favoriteCount,
      userId,
      orgId,
      isFavorite: true,
      updatedAt: addDays(new Date(), (OLDER_THAN_THRESHOLD + 30) * -1),
      deletedAt: null,
    });

    const nonFavorites = generateSyncRecords({
      entity: 'query_history',
      count: nonFavoriteCount,
      userId,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), -1),
      deletedAt: null,
    });

    const { count } = await prisma.userSyncData.createMany({
      data: [...oldFavorites, ...nonFavorites],
    });
    expect(count).toEqual(favoriteCount + nonFavoriteCount);

    await cleanUpUserSyncHistory(prisma);

    const remainingFavorites = await prisma.userSyncData.count({
      where: { userId, entity: 'query_history', data: { path: ['isFavorite'], equals: true } },
    });
    const remainingNonFavorites = await prisma.userSyncData.count({
      where: { userId, entity: 'query_history', data: { path: ['isFavorite'], equals: false } },
    });

    expect(remainingFavorites).toEqual(favoriteCount);
    // total excess (favorites + non-favorites - threshold) is removed from non-favorites only
    expect(remainingNonFavorites).toEqual(EXTREME_EXCESS_THRESHOLD - favoriteCount);
  });

  it('Should never prune saved selection sets for age, only above the extreme-excess cap', async () => {
    const userId = randomUUID();
    const orgId = randomUUID();

    await prisma.user.create({
      data: { id: userId, email: `${TEST_PREFIX}-${userId}@test.com`, name: userId },
    });

    const selectionSetCount = EXTREME_EXCESS_THRESHOLD + 100;
    const oldSelectionSets = generateSyncRecords({
      entity: 'selection_set',
      count: selectionSetCount,
      userId,
      orgId,
      updatedAt: addDays(new Date(), (OLDER_THAN_THRESHOLD + 30) * -1),
      deletedAt: null,
    });
    // The same volume of another entity is still pruned
    const oldMappings = generateSyncRecords({
      entity: 'load_saved_mapping',
      count: EXCESS_THRESHOLD + 100,
      userId,
      orgId,
      updatedAt: addDays(new Date(), (OLDER_THAN_THRESHOLD + 30) * -1),
      deletedAt: null,
    });

    await prisma.userSyncData.createMany({ data: [...oldSelectionSets, ...oldMappings] });

    await cleanUpUserSyncHistory(prisma);

    expect(await prisma.userSyncData.count({ where: { userId, entity: 'selection_set' } })).toEqual(EXTREME_EXCESS_THRESHOLD);
    expect(await prisma.userSyncData.count({ where: { userId, entity: 'load_saved_mapping' } })).toEqual(EXCESS_THRESHOLD);
  });

  it('Should keep old saved selection sets above the normal threshold while under the extreme-excess cap', async () => {
    const userId = randomUUID();
    const orgId = randomUUID();

    await prisma.user.create({
      data: { id: userId, email: `${TEST_PREFIX}-${userId}@test.com`, name: userId },
    });

    const selectionSetCount = EXCESS_THRESHOLD + 100;
    const oldSelectionSets = generateSyncRecords({
      entity: 'selection_set',
      count: selectionSetCount,
      userId,
      orgId,
      updatedAt: addDays(new Date(), (OLDER_THAN_THRESHOLD + 30) * -1),
      deletedAt: null,
    });

    await prisma.userSyncData.createMany({ data: oldSelectionSets });

    await cleanUpUserSyncHistory(prisma);

    expect(await prisma.userSyncData.count({ where: { userId, entity: 'selection_set' } })).toEqual(selectionSetCount);
  });

  it('Delete scope should be limited to user+entity', async () => {
    const userId1 = randomUUID();
    const userId2 = randomUUID();
    const userId3 = randomUUID();
    const orgId = randomUUID();

    await prisma.user.createMany({
      data: [
        { id: userId1, email: `${TEST_PREFIX}-${userId1}@test.com`, name: userId1 },
        { id: userId2, email: `${TEST_PREFIX}-${userId2}@test.com`, name: userId2 },
        { id: userId3, email: `${TEST_PREFIX}-${userId3}@test.com`, name: userId3 },
      ],
    });

    const user1_queryHistoryToKeep = generateSyncRecords({
      entity: 'query_history',
      count: EXCESS_THRESHOLD,
      userId: userId1,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), Math.floor(Math.random() * OLDER_THAN_THRESHOLD) * -1),
      deletedAt: null,
    });
    const user1_queryHistoryToDelete = generateSyncRecords({
      entity: 'query_history',
      count: 11,
      userId: userId1,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), (Math.floor(Math.random() * OLDER_THAN_THRESHOLD) + OLDER_THAN_THRESHOLD + 1) * -1),
      deletedAt: null,
    });
    const user1_savedMappingToKeep = generateSyncRecords({
      entity: 'load_saved_mapping',
      count: EXCESS_THRESHOLD,
      userId: userId1,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), Math.floor(Math.random() * OLDER_THAN_THRESHOLD) * -1),
      deletedAt: null,
    });
    const user1_savedMappingToDelete = generateSyncRecords({
      entity: 'load_saved_mapping',
      count: 22,
      userId: userId1,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), (Math.floor(Math.random() * OLDER_THAN_THRESHOLD) + OLDER_THAN_THRESHOLD + 1) * -1),
      deletedAt: null,
    });

    const user2_queryHistory = generateSyncRecords({
      entity: 'query_history',
      count: 554,
      userId: userId2,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), (Math.floor(Math.random() * OLDER_THAN_THRESHOLD) + OLDER_THAN_THRESHOLD + 1) * -1),
      deletedAt: null,
    });
    const user2_savedMapping = generateSyncRecords({
      entity: 'load_saved_mapping',
      count: 543,
      userId: userId2,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), (Math.floor(Math.random() * OLDER_THAN_THRESHOLD) + OLDER_THAN_THRESHOLD + 1) * -1),
      deletedAt: null,
    });
    const user3_queryHistory = generateSyncRecords({
      entity: 'query_history',
      count: EXCESS_THRESHOLD,
      userId: userId3,
      orgId,
      isFavorite: false,
      updatedAt: addDays(new Date(), (Math.floor(Math.random() * OLDER_THAN_THRESHOLD) + OLDER_THAN_THRESHOLD + 1) * -1),
      deletedAt: null,
    });

    const { count } = await prisma.userSyncData.createMany({
      data: [
        ...user1_queryHistoryToKeep,
        ...user1_queryHistoryToDelete,
        ...user1_savedMappingToKeep,
        ...user1_savedMappingToDelete,
        ...user2_queryHistory,
        ...user2_savedMapping,
        ...user3_queryHistory,
      ],
    });
    const dbCount = await prisma.userSyncData.count();
    // ensure insert worked correctly
    expect(count).toEqual(EXCESS_THRESHOLD + 11 + EXCESS_THRESHOLD + 22 + 554 + 543 + EXCESS_THRESHOLD);
    expect(count).toEqual(dbCount);

    await cleanUpUserSyncHistory(prisma);

    // All excess records should have been deleted
    expect(await prisma.userSyncData.count({ where: { userId: userId1, entity: 'query_history' } })).toEqual(EXCESS_THRESHOLD);
    expect(await prisma.userSyncData.count({ where: { userId: userId1, entity: 'load_saved_mapping' } })).toEqual(EXCESS_THRESHOLD);
    expect(await prisma.userSyncData.count({ where: { userId: userId2, entity: 'query_history' } })).toEqual(554);
    expect(await prisma.userSyncData.count({ where: { userId: userId2, entity: 'load_saved_mapping' } })).toEqual(543);
    expect(await prisma.userSyncData.count({ where: { userId: userId3, entity: 'query_history' } })).toEqual(EXCESS_THRESHOLD);
    expect(await prisma.userSyncData.count({ where: { userId: userId3, entity: 'load_saved_mapping' } })).toEqual(0);
  });
});
