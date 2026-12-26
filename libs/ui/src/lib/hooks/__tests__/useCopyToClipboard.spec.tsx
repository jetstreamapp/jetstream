import { act, renderHook } from '@testing-library/react';
import copyToClipboard from 'copy-to-clipboard';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCopyToClipboard } from '../useCopyToClipboard';

vi.mock('copy-to-clipboard', () => ({ default: vi.fn(() => true) }));

describe('useCopyToClipboard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(copyToClipboard).mockClear().mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('copies the text and resets after the delay', () => {
    const { result } = renderHook(() => useCopyToClipboard('some text', 1500));
    expect(result.current[0]).toBe(false);

    act(() => result.current[1]());
    expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith('some text');
    expect(result.current[0]).toBe(true);

    act(() => void vi.advanceTimersByTime(1499));
    expect(result.current[0]).toBe(true);
    act(() => void vi.advanceTimersByTime(1));
    expect(result.current[0]).toBe(false);
  });

  it('does not report success when the copy fails', () => {
    vi.mocked(copyToClipboard).mockReturnValue(false);
    const { result } = renderHook(() => useCopyToClipboard('some text', 1500));

    act(() => result.current[1]());
    expect(result.current[0]).toBe(false);
  });

  it('clears the timer on unmount', () => {
    const { result, unmount } = renderHook(() => useCopyToClipboard('some text', 1500));
    act(() => result.current[1]());
    expect(vi.getTimerCount()).toBe(1);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
