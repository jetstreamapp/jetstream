import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useElementHeight } from '../useElementHeight';

function Harness() {
  const { height, ref } = useElementHeight();
  return (
    <div ref={ref} data-testid="element">
      {height ?? 'unmeasured'}
    </div>
  );
}

describe('useElementHeight', () => {
  let notifyResize: (height: number) => void;
  const observe = vi.fn();
  const disconnect = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          notifyResize = (height) =>
            act(() => callback([{ contentRect: { height } } as ResizeObserverEntry], this as unknown as ResizeObserver));
        }
        observe = observe;
        disconnect = disconnect;
      },
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    observe.mockClear();
    disconnect.mockClear();
  });

  it('reports the first height at once and then throttles, ending on the latest', () => {
    render(<Harness />);
    const element = screen.getByTestId('element');
    expect(observe).toHaveBeenCalledExactlyOnceWith(element);
    expect(element.textContent).toBe('unmeasured');

    notifyResize(150);
    expect(element.textContent).toBe('150');

    notifyResize(200);
    notifyResize(250);
    expect(element.textContent).toBe('150');
    act(() => void vi.advanceTimersByTime(50));
    expect(element.textContent).toBe('250');
  });

  it('disconnects and drops a pending update on unmount', () => {
    const { unmount } = render(<Harness />);
    notifyResize(150);
    notifyResize(200);
    unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
