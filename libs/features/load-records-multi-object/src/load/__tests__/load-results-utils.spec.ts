import { LoadMultiObjectRequestWithResult, LoadMultiObjectRun } from '../../load-records-multi-object-types';
import { buildRecordResultRows } from '../load-results-utils';

function buildRun(
  runId: number,
  isSuccessByRefId: Record<string, boolean | null>,
  { finishedAt = new Date() }: { finishedAt?: Date | null } = {},
): LoadMultiObjectRun {
  const requests = Object.entries(isSuccessByRefId).map(([referenceId, isSuccess]) => ({
    key: referenceId,
    dataWithResultsByGraphId: { [referenceId]: { graphId: referenceId, isSuccess, compositeRequest: [], compositeResponse: null } },
    recordWithResponseByRefId: {
      [referenceId]: {
        referenceId,
        graphId: referenceId,
        sobject: 'Account',
        operation: 'INSERT',
        worksheet: 'Sheet1',
        rowIndex: 0,
        response:
          isSuccess === null
            ? null
            : { body: isSuccess ? { id: `001-${referenceId}`, created: true } : { errorCode: 'ERR', message: 'bad' } },
      },
    },
  })) as unknown as LoadMultiObjectRequestWithResult[];
  return { runId, type: runId === 0 ? 'initial' : 'retry', requests, startedAt: new Date(), finishedAt, cancelled: false };
}

describe('buildRecordResultRows', () => {
  it('keeps the earlier outcome of records that were not sent by a cancelled run', () => {
    const rows = buildRecordResultRows([buildRun(0, { loaded: true, failed: false }), buildRun(1, { loaded: null, failed: null })], {});

    expect(rows).toEqual([
      expect.objectContaining({ referenceId: 'loaded', _success: true, _id: '001-loaded', runId: 0 }),
      expect.objectContaining({ referenceId: 'failed', _success: false, status: 'ERR: bad', runId: 0 }),
    ]);
  });

  it('shows records as pending while the later run is in progress', () => {
    const rows = buildRecordResultRows([buildRun(0, { failed: false }), buildRun(1, { failed: null }, { finishedAt: null })], {});

    expect(rows).toEqual([expect.objectContaining({ _success: null, runId: 1 })]);
  });

  it('uses the outcome of the latest run that sent the record', () => {
    const rows = buildRecordResultRows([buildRun(0, { failed: false }), buildRun(1, { failed: true })], {});

    expect(rows).toEqual([expect.objectContaining({ _success: true, runId: 1 })]);
  });
});
