import { describe, expect, it, vi } from 'vitest';
import { createBufferedEvent } from '../buffered-event';

describe('createBufferedEvent', () => {
  it('delivers what arrived before the first subscriber exactly once, in order', () => {
    const event = createBufferedEvent<string>();
    event.emit('first');
    event.emit('second');
    const subscriber = vi.fn();
    const laterSubscriber = vi.fn();

    event.subscribe(subscriber);
    event.subscribe(laterSubscriber);

    expect(subscriber.mock.calls).toEqual([['first'], ['second']]);
    expect(laterSubscriber).not.toHaveBeenCalled();
  });

  it('does not deliver to a subscriber that left, and keeps the payload for the next one', () => {
    const event = createBufferedEvent<string>();
    const previousSubscriber = vi.fn();
    const unsubscribe = event.subscribe(previousSubscriber);
    unsubscribe();
    event.emit('file');
    const nextSubscriber = vi.fn();

    event.subscribe(nextSubscriber);

    expect(previousSubscriber).not.toHaveBeenCalled();
    expect(nextSubscriber).toHaveBeenCalledExactlyOnceWith('file');
  });
});
