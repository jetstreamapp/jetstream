import { withRunLock } from '../run-lock';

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
