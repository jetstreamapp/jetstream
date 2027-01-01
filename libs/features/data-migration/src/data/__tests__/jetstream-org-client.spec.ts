import { ApiRequestError, bulkApiGetJob, manualRequest, query } from '@jetstream/shared/data';
import type { SalesforceOrgUi } from '@jetstream/types';
import { JetstreamOrgClient } from '../jetstream-org-client';

vi.mock('@jetstream/shared/data', async () => ({
  ...(await vi.importActual<object>('../../../../../shared/data/src/lib/client-data-errors')),
  query: vi.fn(),
  bulkApiGetJob: vi.fn(),
  manualRequest: vi.fn(),
}));

const ORG_ID = '00D000000000001AAA';

function createClient(org: Partial<SalesforceOrgUi> = {}) {
  return new JetstreamOrgClient(
    {
      organizationId: ORG_ID,
      userId: '005000000000001AAA',
      label: 'QA',
      instanceUrl: 'https://acme--qa.sandbox.my.salesforce.com',
      ...org,
    } as SalesforceOrgUi,
    'v68.0',
  );
}

function answer(...records: object[]) {
  vi.mocked(query).mockResolvedValue({ queryResults: { records } } as unknown as Awaited<ReturnType<typeof query>>);
}

it('takes the time in the org from the headers of an answer', async () => {
  const answerWith = (headers: string | null) => vi.mocked(manualRequest).mockResolvedValue({ error: false, status: 200, headers });
  answerWith(JSON.stringify({ date: 'Mon, 05 Jan 2026 12:00:00 GMT' }));
  expect(await createClient().serverTime()).toBe(Date.UTC(2026, 0, 5, 12));
  answerWith('{}');
  expect(await createClient().serverTime()).toBeUndefined();
  answerWith(null);
  expect(await createClient().serverTime()).toBeUndefined();
});

describe('JetstreamOrgClient.info', () => {
  beforeEach(() => {
    vi.mocked(query).mockReset();
  });

  it('trusts the org over the stored record, and asks once', async () => {
    answer({ Id: ORG_ID, IsSandbox: false });
    const client = createClient({ orgIsSandbox: true });
    expect((await client.info()).isSandbox).toBe(false);
    await client.info();
    expect(query).toHaveBeenCalledTimes(1);

    answer({ Id: ORG_ID.slice(0, 15), IsSandbox: true });
    expect(await createClient({ orgIsSandbox: undefined }).info()).toMatchObject({ orgId: ORG_ID, isSandbox: true, sandboxName: 'qa' });
  });

  it.each([
    ['no record', []],
    ['no value', [{ Id: ORG_ID }]],
    ['no Id', [{ IsSandbox: true }]],
  ])('does not know what the org is when it answers with %s, and asks again next time', async (_name, records) => {
    answer(...records);
    const client = createClient({ orgIsSandbox: true });
    expect((await client.info()).isSandbox).toBeNull();
    answer({ Id: ORG_ID, IsSandbox: true });
    expect((await client.info()).isSandbox).toBe(true);
  });

  it.each([
    ['the error code', new ApiRequestError('Not supported', 400, { code: 'INVALID_TYPE' })],
    ['an unsupported object', new Error("sObject type 'Organization' is not supported. If you are attempting to use a custom object…")],
    ['an unknown field', new Error("No such column 'IsSandbox' on entity 'Organization'.")],
    ['missing access', new Error('insufficient access rights on cross-reference id')],
  ])('does not know what the org is when the user cannot read it, told by %s', async (_name, error) => {
    vi.mocked(query).mockRejectedValue(error);
    expect((await createClient({ orgIsSandbox: true }).info()).isSandbox).toBeNull();
  });

  it('refuses a connection that leads to another org', async () => {
    answer({ Id: '00D000000000002AAA', IsSandbox: true });
    await expect(createClient().info()).rejects.toThrow('QA is now connected to a different org');
  });

  it('says to try again after a failed request, and does', async () => {
    vi.mocked(query).mockRejectedValueOnce(new ApiRequestError('A network error occurred'));
    const client = createClient();
    await expect(client.info()).rejects.toThrow('Could not check which org QA is connected to. Try again. A network error occurred');
    answer({ Id: ORG_ID, IsSandbox: true });
    expect((await client.info()).isSandbox).toBe(true);
  });
});

describe('JetstreamOrgClient.bulkPoll', () => {
  const ref = { jobId: 'job', batchId: 'batch' };
  const poll = (batch: object) => {
    vi.mocked(bulkApiGetJob).mockResolvedValue({ batches: [{ id: 'batch', ...batch }] } as Awaited<ReturnType<typeof bulkApiGetJob>>);
    return createClient().bulkPoll(ref);
  };

  it('says how many records were looked at and when the batch was over', async () => {
    expect(
      await poll({
        state: 'Failed',
        stateMessage: 'Internal error',
        numberRecordsProcessed: '200',
        systemModstamp: '2026-01-05T12:00:00.000Z',
      }),
    ).toEqual({ state: 'failed', message: 'Internal error', processed: 200, completedAtServerMs: Date.UTC(2026, 0, 5, 12) });
    expect(await poll({ state: 'Failed', numberRecordsProcessed: 0 })).toMatchObject({ processed: 0 });
  });

  it('does not make up what the org did not say', async () => {
    const status = await poll({ state: 'Failed' });
    expect(status.processed).toBeUndefined();
    expect(status.completedAtServerMs).toBeUndefined();
  });
});
