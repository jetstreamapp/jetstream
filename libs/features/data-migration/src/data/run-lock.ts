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

const START_LOCK = 'jetstream-start-writing';
const WRITE_LOCK_PREFIX = 'jetstream-write-';

/** Migrations that are writing to an org right now, in any tab or window */
export async function listWritingRunIds(): Promise<Set<string>> {
  const { held = [] } = (await globalThis.navigator?.locks?.query()) ?? {};
  return new Set(held.flatMap(({ name }) => (name?.startsWith(WRITE_LOCK_PREFIX) ? [name.slice(WRITE_LOCK_PREFIX.length)] : [])));
}

/**
 * Marks a migration as writing for as long as the work takes, unless `findBlocker` finds something that has to be over
 * first, which is then what this resolves to. Only one migration at a time looks and marks itself, so of two that
 * start together the second one sees the first.
 */
export async function withWriteLock<T>(
  runId: string,
  findBlocker: () => Promise<T | null>,
  work: () => Promise<unknown>,
): Promise<T | null> {
  const locks = globalThis.navigator?.locks;
  if (!locks) {
    const blocker = await findBlocker();
    if (!blocker) {
      await work();
    }
    return blocker;
  }
  let writing: Promise<unknown> | undefined;
  const blocker = await locks.request(START_LOCK, async () => {
    const found = await findBlocker();
    if (!found) {
      await new Promise<void>((resolve, reject) => {
        writing = locks.request(`${WRITE_LOCK_PREFIX}${runId}`, () => {
          resolve();
          return work();
        });
        writing.catch(reject);
      });
    }
    return found;
  });
  await writing;
  return blocker;
}

const STATUS_LOCK_PREFIX = 'jetstream-status-';
let lastStatusWork: Promise<unknown> = Promise.resolve();

/**
 * Reading how far a migration got and saving that for the list is one step, in every tab. Otherwise a slow read could
 * be saved after a newer one. Unlike the lock of a run it waits for its turn, and a running stage does not hold it.
 */
export function withStatusLock<T>(runId: string, work: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  if (locks) {
    return locks.request(`${STATUS_LOCK_PREFIX}${runId}`, work);
  }
  const current = lastStatusWork.then(work);
  lastStatusWork = current.catch(() => undefined);
  return current;
}
