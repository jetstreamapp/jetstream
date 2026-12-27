import { ENV, prisma } from '@jetstream/api-config';
import { SalesforceApi } from '@jetstream/prisma';

const VERSION_REPLACE = '{{version}}';

export async function findAll(): Promise<SalesforceApi[]> {
  return (await prisma.orm.public.SalesforceApi.orderBy([(api) => api.groupName.asc(), (api) => api.name.asc()]).all()).map((item) => {
    item.url = item.url?.replace(VERSION_REPLACE, ENV.SFDC_API_VERSION) || '';
    return item;
  });
}
