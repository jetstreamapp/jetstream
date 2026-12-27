import { AsyncJobNew } from '@jetstream/types';
import { act, render, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { fromJetstreamEvents } from '../../jetstream-events';
import { Jobs } from '../Jobs';
import { jobsState } from '../jobs.state';

const { saveFile } = vi.hoisted(() => ({ saveFile: vi.fn() }));

vi.mock('@jetstream/shared/ui-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/ui-utils')>()),
  isDesktop: () => true,
  // The token is treated as missing once it is close to expiring
  getExternalGoogleAccessToken: () => null,
  saveFile,
}));

describe('Jobs', () => {
  it('keeps the result of a job that finishes synchronously and the jobs that were already listed', async () => {
    const store = createStore();
    store.set(jobsState, { existing: { id: 'existing', type: 'BulkDelete', status: 'success' } as any });
    render(
      <Provider store={store}>
        <MemoryRouter>
          <Jobs />
        </MemoryRouter>
      </Provider>,
    );

    await act(async () => {
      fromJetstreamEvents.emit({
        type: 'newJob',
        payload: [
          {
            type: 'UploadToGoogle',
            title: 'Upload',
            org: { uniqueId: 'org-1' },
            meta: { fileName: 'records', fileData: 'Id', fileType: 'csv' },
          },
        ] as unknown as AsyncJobNew[],
      });
    });

    expect(saveFile).toHaveBeenCalledTimes(1);
    const [newJob, existingJob] = Object.values(store.get(jobsState));
    expect(newJob).toMatchObject({ type: 'UploadToGoogle', status: 'finished-warning' });
    expect(newJob.statusMessage).toContain('saving to Google failed');
    expect(existingJob.id).toBe('existing');
  });

  it('does not save a file again when the job already wrote it', async () => {
    saveFile.mockClear();
    const store = createStore();
    render(
      <Provider store={store}>
        <MemoryRouter>
          <Jobs />
        </MemoryRouter>
      </Provider>,
    );

    await act(async () => {
      fromJetstreamEvents.emit({
        type: 'newJob',
        payload: [
          {
            type: 'BulkDownload',
            title: 'Download Records',
            org: { uniqueId: 'org-1' },
            meta: {
              fileFormat: 'csv',
              fields: ['Id'],
              records: [{ Id: '1' }],
              nextRecordsUrl: null,
              hasAllRecords: false,
              totalRecordCount: 1,
              useBulkApi: false,
              destination: {
                fileHandle: { createWritable: async () => ({ write: async () => {}, close: async () => {} }) },
                format: 'csv',
              },
            },
          },
        ] as unknown as AsyncJobNew[],
      });
    });

    await waitFor(() => expect(Object.values(store.get(jobsState))[0]).toMatchObject({ status: 'success' }));
    expect(saveFile).not.toHaveBeenCalled();
  });
});
