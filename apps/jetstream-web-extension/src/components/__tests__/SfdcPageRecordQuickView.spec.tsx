import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

describe('SfdcPageRecordQuickView Escape handling', () => {
  let salesforceInput: HTMLInputElement;
  let salesforceKeydown: ReturnType<typeof vi.fn<(event: KeyboardEvent) => void>>;

  beforeEach(() => {
    // Never resolves: these tests only exercise Escape handling, not the record load
    vi.mocked(getApiClientFromHost).mockReturnValue(new Promise(() => undefined));
    // Stands in for a field on the host Salesforce page, outside the quick view
    salesforceInput = document.createElement('input');
    salesforceKeydown = vi.fn<(event: KeyboardEvent) => void>();
    salesforceInput.addEventListener('keydown', salesforceKeydown);
    document.body.appendChild(salesforceInput);
  });

  afterEach(() => {
    salesforceInput.remove();
  });

  function renderQuickView() {
    const onClose = vi.fn();
    render(
      <SfdcPageRecordQuickView sfHost="example.my.salesforce.com" recordId="001000000000001AAA" sobject="Account" onClose={onClose} />,
    );
    return { onClose };
  }

  it('closes and consumes Escape pressed inside the quick view', () => {
    const { onClose } = renderQuickView();
    const dialog = screen.getByRole('dialog');
    const closeButton = screen.getByTitle('Close');
    closeButton.focus();
    expect(dialog.contains(document.activeElement)).toBe(true);

    const outerListener = vi.fn();
    document.addEventListener('keydown', outerListener);
    fireEvent.keyDown(closeButton, { key: 'Escape' });
    document.removeEventListener('keydown', outerListener);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(outerListener).not.toHaveBeenCalled();
  });

  it('leaves Escape pressed in a Salesforce page field alone', () => {
    const { onClose } = renderQuickView();
    salesforceInput.focus();

    fireEvent.keyDown(salesforceInput, { key: 'Escape' });

    expect(onClose).not.toHaveBeenCalled();
    expect(salesforceKeydown).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(salesforceInput);
  });
});
