import { axeScan } from '@jetstream/test-utils';
import { act, createEvent, fireEvent, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { FileSelector, FileSelectorProps } from '../FileSelector';
import { readFileForUpload } from '../file-selector-utils';

vi.mock('../file-selector-utils', () => ({ readFileForUpload: vi.fn() }));

const file = new File(['content'], 'records.xlsx');
const fileContent = { filename: 'records.xlsx', extension: '.xlsx', content: 'content' } as Awaited<ReturnType<typeof readFileForUpload>>;

function getElement(props: Partial<FileSelectorProps>) {
  return <FileSelector id="file" label="File" allowFromClipboard onReadFile={vi.fn()} {...props} />;
}

function pasteFile() {
  const event = createEvent.paste(window);
  Object.defineProperty(event, 'clipboardData', { value: { items: [{ kind: 'file', type: '', getAsFile: () => file }] } });
  fireEvent(window, event);
}

describe('FileSelector', () => {
  beforeEach(() => {
    vi.mocked(readFileForUpload).mockReset().mockResolvedValue(fileContent);
  });

  test('gives a pasted file to the callback from the latest render', async () => {
    const onReadFileOrgA = vi.fn();
    const onReadFileOrgB = vi.fn();
    const { rerender } = render(getElement({ onReadFile: onReadFileOrgA }));
    rerender(getElement({ onReadFile: onReadFileOrgB }));

    pasteFile();

    await waitFor(() => expect(onReadFileOrgB).toHaveBeenCalledWith(fileContent));
    expect(onReadFileOrgA).not.toHaveBeenCalled();
  });

  test('ignores dropped and pasted files while disabled', async () => {
    const { container } = render(getElement({ disabled: true }));
    const dropzone = container.querySelector('.slds-file-selector__dropzone') as HTMLElement;

    fireEvent.dragEnter(dropzone);
    expect(dropzone.className).not.toContain('slds-has-drag-over');
    await act(async () => {
      fireEvent.drop(dropzone, { dataTransfer: { files: [file] } });
      pasteFile();
    });

    expect(readFileForUpload).not.toHaveBeenCalled();
  });

  test('removes the drag highlight once a file is dropped', async () => {
    const onReadFile = vi.fn();
    const { container } = render(getElement({ onReadFile }));
    expect((await axeScan(container)).violations).toEqual([]);
    const dropzone = container.querySelector('.slds-file-selector__dropzone') as HTMLElement;

    fireEvent.dragEnter(dropzone);
    expect(dropzone.className).toContain('slds-has-drag-over');
    fireEvent.drop(dropzone, { dataTransfer: { files: [file] } });

    await waitFor(() => expect(onReadFile).toHaveBeenCalledWith(fileContent));
    expect(dropzone.className).not.toContain('slds-has-drag-over');
  });
});
