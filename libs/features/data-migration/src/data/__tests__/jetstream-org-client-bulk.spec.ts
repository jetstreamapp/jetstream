import { AxiosAdapterConfig, bulkApiGetJob } from '@jetstream/shared/data';
import type { SalesforceOrgUi } from '@jetstream/types';
import { JetstreamOrgClient } from '../jetstream-org-client';

const org = { uniqueId: 'org', organizationId: '00D000000000001AAA', instanceUrl: 'https://acme.my.salesforce.com' } as SalesforceOrgUi;
const COMPLETED = '2026-01-05T14:07:09.000Z';

/** Goes through the real request functions, because those change the dates of a job for the screens that show them */
describe('the end of a Bulk API batch', () => {
  const { adapter } = AxiosAdapterConfig;

  beforeEach(() => {
    AxiosAdapterConfig.adapter = async (config) => ({
      data: {
        data: { id: 'job', batches: [{ id: 'batch', state: 'Completed', createdDate: COMPLETED, systemModstamp: COMPLETED }] },
      },
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    });
  });
  afterEach(() => {
    AxiosAdapterConfig.adapter = adapter;
  });

  it('is the moment Salesforce gave', async () => {
    const status = await new JetstreamOrgClient(org, 'v68.0').bulkPoll({ jobId: 'job', batchId: 'batch' });
    expect(status.completedAtServerMs).toBe(Date.parse(COMPLETED));
  });

  it('is still formatted for everybody else', async () => {
    const [{ createdDate, systemModstamp }] = (await bulkApiGetJob(org, 'job')).batches;
    [createdDate, systemModstamp].forEach((date) => {
      expect(date).toMatch(/\d/);
      expect(date).not.toBe(COMPLETED);
    });
  });
});
