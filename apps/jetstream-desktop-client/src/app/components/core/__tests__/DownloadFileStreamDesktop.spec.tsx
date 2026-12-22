import { fireToast } from '@jetstream/ui';
import { fromJetstreamEvents } from '@jetstream/ui-core';
import { act, cleanup, render } from '@testing-library/react';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DownloadFileStreamDesktop } from '../DownloadFileStreamDesktop';

vi.mock('@jetstream/shared/client-logger', () => ({ logger: { error: vi.fn() } }));
vi.mock('@jetstream/shared/ui-utils', async () => {
  const { useEffect, useState } = await import('react');
  return {
    useObservable: (observable: Subject<unknown>) => {
      const [value, setValue] = useState<unknown>();
      useEffect(() => {
        const subscription = observable.subscribe(setValue);
        return () => subscription.unsubscribe();
      }, [observable]);
      return value;
    },
  };
});
vi.mock('@jetstream/ui', () => ({ fireToast: vi.fn() }));
vi.mock('@jetstream/ui-core', async () => {
  const { Subject: RxSubject } = await import('rxjs');
  const downloads = new RxSubject();
  return { fromJetstreamEvents: { getObservable: () => downloads } };
});

describe('DownloadFileStreamDesktop', () => {
  const downloadBulkApiFile = vi.fn();
  const downloads = fromJetstreamEvents.getObservable('streamFileDownload') as unknown as Subject<unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('electronAPI', { downloadBulkApiFile });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  async function download() {
    render(<DownloadFileStreamDesktop />);
    await act(async () => downloads.next({ link: 'app://jetstream/static/bulk/1/2/file' }));
    expect(downloadBulkApiFile).toHaveBeenCalledTimes(1);
  }

  it('shows why a download failed', async () => {
    downloadBulkApiFile.mockResolvedValue({ success: false, error: 'The job has expired' });
    await download();
    expect(fireToast).toHaveBeenCalledExactlyOnceWith({ type: 'error', message: 'The job has expired' });
  });

  it.each([
    ['the file was saved', { success: true, filePath: '/downloads/file.csv' }],
    ['the user closed the save dialog', { success: false, canceled: true, error: 'Download canceled by user' }],
  ])('shows nothing when %s', async (_description, result) => {
    downloadBulkApiFile.mockResolvedValue(result);
    await download();
    expect(fireToast).not.toHaveBeenCalled();
  });
});
