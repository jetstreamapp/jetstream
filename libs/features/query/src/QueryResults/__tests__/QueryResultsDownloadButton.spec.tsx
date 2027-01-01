import { DownloadFromServerOpts } from '@jetstream/ui';
import { fromJetstreamEvents } from '@jetstream/ui-core';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryResultsDownloadButton } from '../QueryResultsDownloadButton';

const { getIncrementalDownloadFormat, requestDownloadDestination, state } = vi.hoisted(() => ({
  getIncrementalDownloadFormat: vi.fn(),
  requestDownloadDestination: vi.fn(),
  state: { isFlagEnabled: true, isSupported: true, options: {} as Record<string, unknown>, result: undefined as unknown },
}));

vi.mock('@jetstream/ui-core', () => ({
  fromJetstreamEvents: { emit: vi.fn() },
  fromQueryState: { queryIncludeDeletedRecordsState: {} },
  getIncrementalDownloadFormat,
  requestDownloadDestination,
  supportsIncrementalDownload: () => state.isSupported,
}));

vi.mock('@jetstream/ui/app-state', () => ({
  applicationCookieState: {},
  googleDriveAccessState: {},
  useCanAccessTool: () => true,
  useFeatureFlag: () => state.isFlagEnabled,
}));

vi.mock('jotai', () => ({ useAtomValue: () => ({}) }));

vi.mock('@jetstream/ui', () => ({
  Icon: () => null,
  RecordDownloadModal: ({ onDownloadFromServer }: { onDownloadFromServer: (options: DownloadFromServerOpts) => unknown }) => (
    <button onClick={() => (state.result = onDownloadFromServer(state.options as unknown as DownloadFromServerOpts))}>Confirm</button>
  ),
}));

const fileHandle = {} as FileSystemFileHandle;

async function download(options: Partial<DownloadFromServerOpts> = {}, nextRecordsUrl: string | null = 'cursor-1') {
  state.options = { fileFormat: 'csv', fileName: 'records.csv', fields: ['Id'], useBulkApi: false, hasAllRecords: false, ...options };
  render(
    <QueryResultsDownloadButton
      selectedOrg={{ uniqueId: 'org-1' } as any}
      soql="SELECT Id FROM Account"
      disabled={false}
      isTooling={false}
      nextRecordsUrl={nextRecordsUrl}
      fields={['Id']}
      subqueryFields={null}
      records={[]}
      filteredRows={[]}
      selectedRows={[]}
      totalRecordCount={5000}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Download' }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  });
}

function getQueuedDestination() {
  const [event] = vi.mocked(fromJetstreamEvents.emit).mock.calls[0];
  return (event.payload as any)[0].meta.destination;
}

describe('QueryResultsDownloadButton incremental download', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(state, { isFlagEnabled: true, isSupported: true });
    requestDownloadDestination.mockResolvedValue(fileHandle);
    getIncrementalDownloadFormat.mockImplementation((fileFormat: string) => fileFormat);
  });

  it('queues the job with the file the user picked', async () => {
    await download();

    expect(requestDownloadDestination).toHaveBeenCalledWith('records.csv', 'csv');
    expect(getQueuedDestination()).toEqual({ fileHandle, format: 'csv' });
  });

  it.each(['json', 'xlsx'] as const)('asks for a %s file', async (fileFormat) => {
    await download({ fileFormat });

    expect(requestDownloadDestination).toHaveBeenCalledWith('records.csv', fileFormat);
    expect(getQueuedDestination()).toEqual({ fileHandle, format: fileFormat });
  });

  it('queues nothing and keeps the modal open when the user closes the picker', async () => {
    requestDownloadDestination.mockResolvedValue('canceled');

    await download();

    expect(fromJetstreamEvents.emit).not.toHaveBeenCalled();
    await expect(state.result).resolves.toBe(false);
  });

  it('keeps the buffered download when the browser refuses to open the picker', async () => {
    requestDownloadDestination.mockResolvedValue('unavailable');

    await download();

    expect(getQueuedDestination()).toBeNull();
  });

  it.each([
    ['the flag is off', {}, { isFlagEnabled: false }],
    ['the client is not supported', {}, { isSupported: false }],
    ['the Bulk API is used', { useBulkApi: true }, {}],
    ['every record is already loaded', { hasAllRecords: true }, {}],
  ] as const)('does not ask for a file when %s', async (_, options, overrides) => {
    Object.assign(state, overrides);

    await download(options);

    expect(requestDownloadDestination).not.toHaveBeenCalled();
    expect(getQueuedDestination()).toBeNull();
  });

  it('does not ask for a file when the format cannot be written page by page', async () => {
    getIncrementalDownloadFormat.mockReturnValue(null);

    await download({ fileFormat: 'xlsx', includeSubquery: true });

    expect(getIncrementalDownloadFormat).toHaveBeenCalledWith('xlsx', true);
    expect(requestDownloadDestination).not.toHaveBeenCalled();
    expect(getQueuedDestination()).toBeNull();
  });

  it('does not ask for a file when the query has no more pages', async () => {
    await download({}, null);

    expect(requestDownloadDestination).not.toHaveBeenCalled();
  });
});
