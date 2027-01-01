import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getApiClientFromHost } from '../../utils/extension-generic-api-request.utils';
import { sendMessage } from '../../utils/web-extension.utils';
import { SfdcPageButtonUserSearch } from '../SfdcPageButtonUserSearch';

vi.mock('webextension-polyfill', () => ({ default: { runtime: { getURL: (path: string) => `chrome-extension://test/${path}` } } }));
vi.mock('../../utils/extension-generic-api-request.utils', () => ({ getApiClientFromHost: vi.fn() }));
vi.mock('../../utils/web-extension.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/web-extension.utils')>()),
  sendMessage: vi.fn(),
}));

const host = 'acme.my.salesforce.com';

describe('SfdcPageButtonUserSearch', () => {
  beforeEach(() => {
    vi.mocked(sendMessage).mockResolvedValue({ org: { organizationId: '00D1' }, sessionInfo: { hostname: host, key: 'key' } } as never);
    const user = { Id: '005000000000001AAA', Name: 'Ada', Alias: 'ada', Email: 'ada@acme.test', Username: 'ada@acme.test', IsActive: true };
    vi.mocked(getApiClientFromHost).mockResolvedValue({
      query: { query: async () => ({ queryResults: { totalSize: 1, done: true, records: [user] } }) },
    } as never);
  });

  it.each([
    ['/lightning/setup/ManageUsers/home', '/lightning/setup/ManageUsers/home'],
    ['//other.example/path', '/'],
  ])('returns to a path on the org after Login As (%s)', async (sourcePath, expected) => {
    render(<SfdcPageButtonUserSearch sfHost={host} sourcePath={sourcePath} />);
    fireEvent.change(screen.getByPlaceholderText(/Id, Name, Email/), { target: { value: 'ada' } });
    const link = await screen.findByText<HTMLAnchorElement>('Attempt Login As User', undefined, { timeout: 3000 });
    const { origin, searchParams } = new URL(link.href);
    expect(origin).toBe(`https://${host}`);
    expect(searchParams.get('retURL')).toBe(expected);
    expect(searchParams.get('targetURL')).toBe(expected);
  });
});
