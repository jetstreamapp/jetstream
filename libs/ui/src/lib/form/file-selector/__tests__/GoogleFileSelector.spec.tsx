import { GoogleApiClientConfig, useDrivePicker } from '@jetstream/shared/ui-utils';
import { axeScan } from '@jetstream/test-utils';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { GoogleFileSelector } from '../GoogleFileSelector';

vi.mock('@jetstream/shared/ui-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/ui-utils')>()),
  useDrivePicker: vi.fn(),
}));

describe('GoogleFileSelector', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('gives the downloaded file to the callback from the latest render', async () => {
    vi.stubGlobal('google', { picker: { Type: { DOCUMENT: 'document' } } });
    vi.stubGlobal('gapi', { client: { drive: { files: { get: vi.fn().mockResolvedValue({ body: 'content' }) } } } });
    const mockPicker = (data?: unknown) =>
      vi
        .mocked(useDrivePicker)
        .mockReturnValue({ data, loading: false, isVisible: false, openPicker: vi.fn() } as unknown as ReturnType<typeof useDrivePicker>);
    const onReadFileOrgA = vi.fn();
    const onReadFileOrgB = vi.fn();
    const getElement = (onReadFile: () => void) => (
      <GoogleFileSelector id="google" apiConfig={{} as GoogleApiClientConfig} onReadFile={onReadFile} />
    );

    mockPicker();
    const { container, rerender } = render(getElement(onReadFileOrgA));
    expect((await axeScan(container)).violations).toEqual([]);
    mockPicker({ docs: [{ id: 'file-1', name: 'records.xlsx', type: 'file' }] });
    await act(async () => rerender(getElement(onReadFileOrgB)));

    await waitFor(() => expect(onReadFileOrgB).toHaveBeenCalledWith(expect.objectContaining({ name: 'records.xlsx' })));
    expect(onReadFileOrgA).not.toHaveBeenCalled();
  });
});
