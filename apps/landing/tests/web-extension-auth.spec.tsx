import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWebExtensionState } from '../hooks/web-extension.hooks';

describe('useWebExtensionState', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps contacting the content script when another extension exposes chrome.runtime to the page', () => {
    const sendMessage = vi.fn((_extensionId: string, _message: unknown, callback: (response: unknown) => void) => callback(undefined));
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    const postMessage = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);

    const { result } = renderHook(() => useWebExtensionState());
    act(() => {
      vi.advanceTimersByTime(600);
    });

    expect(result.current.status).toBe('loading');
    expect(postMessage).toHaveBeenCalledWith({ message: 'ACKNOWLEDGE' }, window.location.origin);
  });
});
