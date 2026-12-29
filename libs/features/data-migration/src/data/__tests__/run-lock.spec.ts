import { listWritingRunIds, withRunLock, withWriteLock } from '../run-lock';

/** The part of the Web Locks API the migration uses: one holder per name, and no waiting */
function stubLocks() {
  const held = new Set<string>();
  const request = async (name: string, _options: unknown, callback: (lock: unknown) => Promise<unknown>) => {
    if (held.has(name)) {
      return callback(null);
    }
    held.add(name);
    try {
      return await callback({ name });
    } finally {
      held.delete(name);
    }
  };
  vi.stubGlobal('navigator', { locks: { request } });
}

describe('withRunLock', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lets only one of a stage and a settings change through at a time, and both for different runs', async () => {
    stubLocks();
    let release: () => void = () => undefined;
    const stage = withRunLock('run-1', () => new Promise<string>((resolve) => (release = () => resolve('stage done'))));

    const settingsChange = vi.fn(async () => 'saved');
    expect(await withRunLock('run-1', settingsChange)).toEqual({ acquired: false });
    expect(settingsChange).not.toHaveBeenCalled();
    expect(await withRunLock('run-2', settingsChange)).toEqual({ acquired: true, result: 'saved' });

    release();
    expect(await stage).toEqual({ acquired: true, result: 'stage done' });
    expect(await withRunLock('run-1', settingsChange)).toEqual({ acquired: true, result: 'saved' });
  });

  it('releases the lock when the work fails', async () => {
    stubLocks();
    await expect(withRunLock('run-1', () => Promise.reject(new Error('failed')))).rejects.toThrow('failed');
    expect(await withRunLock('run-1', async () => 'next')).toEqual({ acquired: true, result: 'next' });
  });

  it('runs the work where the browser has no lock support', async () => {
    vi.stubGlobal('navigator', {});
    expect(await withRunLock('run-1', async () => 'done')).toEqual({ acquired: true, result: 'done' });
  });
});

describe('withWriteLock', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Locks that wait for their turn, and can be listed */
  function stubWaitingLocks() {
    const queues = new Map<string, Promise<unknown>>();
    const held = new Set<string>();
    const request = (name: string, callback: () => Promise<unknown>) => {
      const run = (queues.get(name) ?? Promise.resolve()).then(async () => {
        held.add(name);
        try {
          return await callback();
        } finally {
          held.delete(name);
        }
      });
      queues.set(
        name,
        run.catch(() => undefined),
      );
      return run;
    };
    vi.stubGlobal('navigator', { locks: { request, query: async () => ({ held: Array.from(held, (name) => ({ name })) }) } });
  }
  const findOther = (ownId: string) => async () => Array.from(await listWritingRunIds()).find((id) => id !== ownId) ?? null;

  it('lets only one of two migrations that start together write, and the other once that is over', async () => {
    stubWaitingLocks();
    let release: () => void = () => undefined;
    const work = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const first = withWriteLock('run-1', findOther('run-1'), work);
    const second = withWriteLock('run-2', findOther('run-2'), work);
    expect(await second).toBe('run-1');
    expect(work).toHaveBeenCalledTimes(1);
    release();
    expect(await first).toBeNull();

    await withWriteLock('run-2', findOther('run-2'), async () => undefined);
    expect((await listWritingRunIds()).size).toBe(0);
  });

  it('passes on what goes wrong, and works without lock support', async () => {
    stubWaitingLocks();
    const fail = () => Promise.reject(new Error('failed'));
    await expect(withWriteLock('run-1', async () => null, fail)).rejects.toThrow('failed');
    await expect(withWriteLock('run-1', fail, vi.fn())).rejects.toThrow('failed');
    vi.stubGlobal('navigator', {});
    const work = vi.fn(async () => undefined);
    expect(await withWriteLock('run-1', async () => 'other', work)).toBe('other');
    expect(work).not.toHaveBeenCalled();
    expect(await withWriteLock('run-1', async () => null, work)).toBeNull();
    expect(work).toHaveBeenCalledTimes(1);
  });
});
