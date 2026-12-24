import * as clientData from '@jetstream/shared/data';
import { BulkJobWithBatches, SalesforceOrgUi } from '@jetstream/types';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as loadRecordsProcess from '../../../utils/load-records-process';
import { LoadRecordsBulkApiResults, LoadRecordsBulkApiResultsProps } from '../LoadRecordsBulkApiResults';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
  bulkApiAbortJob: vi.fn(async () => ({})),
  bulkApiGetRecords: vi.fn(async () => []),
}));

vi.mock('../../../utils/load-records-process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/load-records-process')>()),
  loadBulkApiData: vi.fn(),
}));

vi.mock('../../../utils/data-history-capture', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/data-history-capture')>()),
  captureBulkApiLoadResults: vi.fn(),
  settleHistoryForFailedLoad: vi.fn(),
}));

const records = [{ Name: 'a' }, { Name: 'b' }, { Name: 'c' }];

function buildJob(overrides: Partial<BulkJobWithBatches> = {}): BulkJobWithBatches {
  return {
    id: '750A',
    state: 'Open',
    operation: 'insert',
    numberRecordsProcessed: 0,
    numberRecordsFailed: 0,
    batches: [],
    ...overrides,
  } as BulkJobWithBatches;
}

function buildSummary(jobInfo: BulkJobWithBatches) {
  return {
    jobInfo,
    totalBatches: 2,
    submittedBatchCount: 2,
    batchSummary: [
      { id: 'batch-1', batchNumber: 0, startIndex: 0, recordCount: 2, completed: true, success: true },
      { id: 'batch-2', batchNumber: 1, startIndex: 2, recordCount: 1, completed: true, success: true },
    ],
  };
}

function renderResults() {
  const onFinish = vi.fn();
  render(
    <LoadRecordsBulkApiResults
      {...({
        selectedOrg: { uniqueId: 'org-1' } as SalesforceOrgUi,
        selectedSObject: 'Account',
        fieldMapping: {},
        inputFileData: records,
        inputZipFileData: null,
        apiMode: 'BULK',
        loadType: 'INSERT',
        batchSize: 2,
        insertNulls: false,
        serialMode: false,
        dateFormat: 'MM/DD/YYYY',
        preparedInputData: records,
        historyHandle: { abandonIfUnsettled: vi.fn() },
        onFinish,
      } as unknown as LoadRecordsBulkApiResultsProps)}
    />,
  );
  return { onFinish };
}

describe('LoadRecordsBulkApiResults', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('counts the records of a failed batch as failures and makes them available to retry', async () => {
    const jobInfo = buildJob({
      state: 'Closed',
      numberRecordsProcessed: 2,
      batches: [
        { id: 'batch-1', state: 'Completed' },
        { id: 'batch-2', state: 'Failed' },
      ] as BulkJobWithBatches['batches'],
    });
    vi.mocked(clientData.bulkApiGetRecords).mockResolvedValue([
      { Id: '1', Success: true, Created: true, Error: null },
      { Id: '2', Success: true, Created: true, Error: null },
    ]);
    vi.mocked(loadRecordsProcess.loadBulkApiData).mockImplementation(async (_payload, statusCallback) => {
      statusCallback(buildSummary(jobInfo));
      return { jobInfo, loadError: null };
    });

    const { onFinish } = renderResults();

    await waitFor(() => expect(onFinish).toHaveBeenCalledWith({ success: 2, failure: 1, failedRecords: [records[2]] }));
  });

  it('aborts the job in Salesforce when aborted before the first batch is accepted', async () => {
    let sendStatus: (jobInfo: BulkJobWithBatches) => void = () => undefined;
    vi.mocked(loadRecordsProcess.loadBulkApiData).mockImplementation((_payload, statusCallback) => {
      sendStatus = (jobInfo) => statusCallback(buildSummary(jobInfo));
      return new Promise(() => undefined);
    });
    renderResults();
    await waitFor(() => expect(loadRecordsProcess.loadBulkApiData).toHaveBeenCalled());
    await act(async () => sendStatus(buildJob()));

    await act(async () => fireEvent.click(screen.getByText('Abort Job')));

    expect(clientData.bulkApiAbortJob).toHaveBeenCalledWith({ uniqueId: 'org-1' }, '750A');
  });

  it('aborts the job once it exists when aborted while it is being created', async () => {
    let sendStatus: (jobInfo: BulkJobWithBatches) => void = () => undefined;
    vi.mocked(loadRecordsProcess.loadBulkApiData).mockImplementation((_payload, statusCallback) => {
      sendStatus = (jobInfo) => statusCallback(buildSummary(jobInfo));
      return new Promise(() => undefined);
    });
    renderResults();
    await waitFor(() => expect(loadRecordsProcess.loadBulkApiData).toHaveBeenCalled());

    await act(async () => fireEvent.click(screen.getByText('Abort Job')));
    expect(clientData.bulkApiAbortJob).not.toHaveBeenCalled();

    await act(async () => sendStatus(buildJob()));
    await act(async () => sendStatus(buildJob()));
    expect(clientData.bulkApiAbortJob).toHaveBeenCalledTimes(1);
  });
});
