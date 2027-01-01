import { prisma } from '@jetstream/api-config';

/**
 * Turns a feature flag on for a user. Returns what puts the override back as it was, because a local run can share the
 * database of the developer: one that existed gets its values back, and only one that was created here is deleted.
 */
export async function enableFeatureFlag(key: string, userId: string): Promise<() => Promise<void>> {
  const where = { uniqueFeatureFlagUser: { key, userId } };
  const existing = await prisma.featureFlagOverride.findUnique({ where });
  await prisma.featureFlagOverride.upsert({ where, create: { key, userId, enabled: true }, update: { enabled: true } });

  return async () => {
    if (existing) {
      const { enabled, updatedAt } = existing;
      await prisma.featureFlagOverride.update({ where, data: { enabled, updatedAt } });
    } else {
      await prisma.featureFlagOverride.deleteMany({ where: { key, userId } });
    }
  };
}
