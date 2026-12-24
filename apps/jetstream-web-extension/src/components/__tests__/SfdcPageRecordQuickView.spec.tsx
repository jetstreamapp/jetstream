import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getApiClientFromHost } from '../../utils/extension-generic-api-request.utils';
import { SfdcPageRecordQuickView } from '../SfdcPageRecordQuickView';

vi.mock('../../utils/extension-generic-api-request.utils', () => ({ getApiClientFromHost: vi.fn() }));

const recordOperation = vi.fn();

describe('SfdcPageRecordQuickView', () => {
  beforeEach(() => {
    recordOperation.mockReset();
    vi.mocked(getApiClientFromHost).mockResolvedValue({ sobject: { recordOperation } } as unknown as Awaited<
      ReturnType<typeof getApiClientFromHost>
    >);
  });

  function renderQuickView() {
    render(<SfdcPageRecordQuickView sfHost="example.my.salesforce.com" recordId="001000000000001AAA" sobject="Account" />);
  }

  it('shows the record fields', async () => {
    recordOperation.mockResolvedValue([{ attributes: { type: 'Account' }, Name: 'Acme' }]);
    renderQuickView();
    expect(await screen.findByText('Acme')).toBeTruthy();
  });

  it('shows an error instead of listing the error response as record fields', async () => {
    recordOperation.mockResolvedValue([
      { success: false, errors: [{ fields: [], message: 'NOT_FOUND', statusCode: 'The requested resource does not exist' }] },
    ]);
    renderQuickView();
    expect(await screen.findByText('Failed to load record: NOT_FOUND: The requested resource does not exist')).toBeTruthy();
    expect(screen.queryByText('success')).toBeNull();
  });
});
