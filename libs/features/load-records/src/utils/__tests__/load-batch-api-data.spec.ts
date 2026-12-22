import * as clientData from '@jetstream/shared/data';
import { LoadDataPayload, RecordResultWithRecord, SalesforceOrgUi } from '@jetstream/types';
import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadBatchApiData } from '../load-records-process';

vi.mock('@jetstream/shared/data');

function buildPayload(overrides: Partial<LoadDataPayload>): LoadDataPayload {
  return {
    org: {} as SalesforceOrgUi,
    data: [],
    sObject: 'Account',
    apiMode: 'BATCH',
    type: 'INSERT',
    batchSize: 200,
    serialMode: true,
    ...overrides,
  } as LoadDataPayload;
}

async function load(payload: LoadDataPayload): Promise<RecordResultWithRecord[]> {
  const output: RecordResultWithRecord[] = [];
  await loadBatchApiData(
    payload,
    (records) => output.push(...records),
    () => false,
  );
  return output;
}

describe('loadBatchApiData', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('attributes delete results to the correct record when some records have no Id', async () => {
    const data = [{ Name: 'no-id-1' }, { Id: '001A' }, { Name: 'no-id-2' }, { Id: '001B' }, { Id: '001C' }];
    vi.mocked(clientData.genericRequest).mockResolvedValue([
      { id: '001A', success: true, errors: [] },
      { id: '001B', success: false, errors: [{ fields: [], message: 'locked', statusCode: 'UNABLE_TO_LOCK_ROW' }] },
      { id: '001C', success: true, errors: [] },
    ]);

    const results = await load(buildPayload({ type: 'DELETE', data }));

    expect(results.map(({ record }) => record)).toEqual(data);
    expect(results.map((result) => (result.success ? result.id : result.errors[0].statusCode))).toEqual([
      'MISSING_ID',
      '001A',
      'MISSING_ID',
      'UNABLE_TO_LOCK_ROW',
      '001C',
    ]);
  });

  it('does not submit records whose attachment is missing from the zip file', async () => {
    const zip = new JSZip();
    zip.file('found.txt', 'content');
    const zipData = await zip.generateAsync({ type: 'arraybuffer' });
    const data = [
      { Name: 'missing', Body: 'missing.txt' },
      { Name: 'found', Body: 'found.txt' },
      { Name: 'blank', Body: null },
    ];
    vi.mocked(clientData.sobjectUploadBinaryUpload).mockResolvedValue([
      { id: '00P1', success: true },
      { id: '00P2', success: true },
    ]);

    const results = await load(buildPayload({ sObject: 'Attachment', data, zipData, binaryBodyField: 'Body' }));

    expect(clientData.sobjectUploadBinaryUpload).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      expect.objectContaining({ success: true, id: '00P1', record: data[1] }),
      expect.objectContaining({ success: true, id: '00P2', record: data[2] }),
      expect.objectContaining({
        success: false,
        record: data[0],
        errors: [expect.objectContaining({ message: 'File "missing.txt" was not found in the zip file.' })],
      }),
    ]);
  });
});
