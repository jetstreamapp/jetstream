import { vi } from 'vitest';
import type { World } from './world';

/** Time that only moves when a test says so, or when the engine waits. Has to be undone with `stop`. */
export function startVirtualTime(world: World) {
  let monotonicMs = 1000;
  const realSetTimeout = globalThis.setTimeout;
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 5, 12) });
  vi.spyOn(performance, 'now').mockImplementation(() => monotonicMs);

  /** Time goes by, for the org, this device and the page alike */
  function pass(milliseconds: number) {
    monotonicMs += milliseconds;
    vi.setSystemTime(Date.now() + milliseconds);
  }

  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, milliseconds = 0) => {
    pass(milliseconds);
    return realSetTimeout(callback, 0);
  }) as typeof setTimeout);

  return {
    pass,
    /** Somebody, or a time server, sets the clock of this device. No time goes by. */
    moveDeviceClock(milliseconds: number) {
      vi.setSystemTime(Date.now() + milliseconds);
      world.target.clockOffsetMs -= milliseconds;
    },
    /** What was stored is still there, what was in memory is not */
    reload() {
      monotonicMs = 1000;
      world.ledger = Object.assign(Object.create(Object.getPrototypeOf(world.ledger)), world.ledger);
    },
    serverNow: () => new Date(Date.now() + world.target.clockOffsetMs).toISOString(),
    stop() {
      vi.restoreAllMocks();
      vi.useRealTimers();
    },
  };
}
