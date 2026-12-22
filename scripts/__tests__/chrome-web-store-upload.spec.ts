import { describe, expect, it, vi } from 'vitest';
import { waitForUpload } from '../lib/chrome-web-store-upload.mjs';

describe('waitForUpload', () => {
  const options = { expectedVersion: '1.2.3', pollIntervalMs: 0, maxPolls: 3 };

  it('accepts a finished upload without polling', async () => {
    const fetchUploadState = vi.fn();
    await waitForUpload({ uploadState: 'SUCCEEDED', crxVersion: '1.2.3' }, { ...options, fetchUploadState });
    expect(fetchUploadState).not.toHaveBeenCalled();
  });

  it.each(['IN_PROGRESS', 'UPLOAD_IN_PROGRESS'])('polls while the upload is %s', async (uploadState) => {
    const fetchUploadState = vi.fn().mockResolvedValueOnce(uploadState).mockResolvedValueOnce('SUCCEEDED');
    await waitForUpload({ uploadState }, { ...options, fetchUploadState });
    expect(fetchUploadState).toHaveBeenCalledTimes(2);
  });

  it('rejects when processing fails after being in progress', async () => {
    const fetchUploadState = vi.fn().mockResolvedValue('FAILED');
    await expect(waitForUpload({ uploadState: 'IN_PROGRESS' }, { ...options, fetchUploadState })).rejects.toThrow('state: FAILED');
  });

  it('gives up when the upload never finishes', async () => {
    const fetchUploadState = vi.fn().mockResolvedValue('IN_PROGRESS');
    await expect(waitForUpload({ uploadState: 'IN_PROGRESS' }, { ...options, fetchUploadState })).rejects.toThrow('still processing');
    expect(fetchUploadState).toHaveBeenCalledTimes(3);
  });

  it.each([{ uploadState: 'FAILED' }, {}])('rejects an upload that was not accepted: %o', async (response) => {
    await expect(waitForUpload(response, { ...options, fetchUploadState: vi.fn() })).rejects.toThrow('did not accept');
  });

  it('rejects an upload of a different version', async () => {
    const response = { uploadState: 'SUCCEEDED', crxVersion: '1.2.2' };
    await expect(waitForUpload(response, { ...options, fetchUploadState: vi.fn() })).rejects.toThrow('received version 1.2.2');
  });
});
