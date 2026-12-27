/** Every lock of a migration starts with this, so the running ones can be told from the locks that are held */
export const RUN_LOCK_PREFIX = 'jetstream-migration-';

/**
 * One lock per migration run, shared by every tab and window of this browser. A stage holds it for as long as it
 * runs and a settings change holds it while it is saved, so neither can happen underneath the other.
 */
export async function withRunLock<T>(runId: string, work: () => Promise<T>): Promise<{ acquired: true; result: T } | { acquired: false }> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) {
    return { acquired: true, result: await work() };
  }
  return locks.request(`${RUN_LOCK_PREFIX}${runId}`, { ifAvailable: true }, async (lock) => {
    if (!lock) {
      return { acquired: false as const };
    }
    return { acquired: true as const, result: await work() };
  });
}
