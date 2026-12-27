import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadBlob } from '../download-blob';

describe('downloadBlob', () => {
  const createObjectURL = vi.fn(() => 'blob:test-url');
  const revokeObjectURL = vi.fn();
  const clickedAnchors: HTMLAnchorElement[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    // jsdom does not implement object URLs
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
    vi.spyOn(HTMLAnchorElement.prototype, 'dispatchEvent').mockImplementation(function (this: HTMLAnchorElement, event) {
      if (event.type === 'click') {
        clickedAnchors.push(this);
      }
      return true;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    createObjectURL.mockClear();
    revokeObjectURL.mockClear();
    clickedAnchors.length = 0;
  });

  it('clicks a download link for the blob', () => {
    const blob = new Blob(['content'], { type: 'text/csv' });
    downloadBlob(blob, 'records.csv');
    vi.advanceTimersByTime(0);

    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(clickedAnchors).toHaveLength(1);
    expect(clickedAnchors[0].download).toBe('records.csv');
    expect(clickedAnchors[0].getAttribute('href')).toBe('blob:test-url');
  });

  it('keeps the object url alive after the click and revokes it later', () => {
    downloadBlob(new Blob(['content']), 'records.csv');

    vi.advanceTimersByTime(39_000);
    expect(clickedAnchors).toHaveLength(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_000);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:test-url');
  });
});
