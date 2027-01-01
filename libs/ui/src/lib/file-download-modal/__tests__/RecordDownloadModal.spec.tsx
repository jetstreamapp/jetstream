import { SalesforceOrgUi } from '@jetstream/types';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Profiler, ProfilerOnRenderCallback, useEffect } from 'react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { RecordDownloadModal, RecordDownloadModalProps } from '../RecordDownloadModal';

vi.mock('@jetstream/shared/data', () => ({
  describeSObject: vi.fn().mockResolvedValue({ data: { childRelationships: [] } }),
}));

const saveFile = vi.hoisted(() => vi.fn());
// The real writer by default; a test can swap in a slow build with mockImplementationOnce
const prepareExcelFile = vi.hoisted(() => vi.fn());
vi.mock('@jetstream/shared/ui-utils', async (importOriginal) => {
  const original = await importOriginal<typeof import('@jetstream/shared/ui-utils')>();
  prepareExcelFile.mockImplementation(original.prepareExcelFile);
  return { ...original, saveFile, prepareExcelFile };
});

vi.mock('../options/FileDownloadGoogle', () => ({
  default: function MockFileDownloadGoogle({ onSignInChanged }: { onSignInChanged: (signedIn: boolean) => void }) {
    useEffect(() => onSignInChanged(true), [onSignInChanged]);
    return null;
  },
}));

const LS_KEY = 'RECENT_FILE_FORMAT_RecordDownloadModal';

const org = { uniqueId: 'org-1', username: 'test@example.com' } as SalesforceOrgUi;
const records = [
  { Id: '001', Name: 'Record 1' },
  { Id: '002', Name: 'Record 2' },
];

function setup(props: Partial<RecordDownloadModalProps> = {}) {
  const onDownload = vi.fn();
  const onDownloadFromServer = vi.fn();
  render(
    <MemoryRouter>
      <RecordDownloadModal
        org={org}
        googleIntegrationEnabled={false}
        googleShowUpgradeToPro={false}
        google_apiKey=""
        google_appId=""
        google_clientId=""
        downloadModalOpen
        fields={['Id', 'Name']}
        records={records}
        onModalClose={vi.fn()}
        onDownload={onDownload}
        onDownloadFromServer={onDownloadFromServer}
        {...props}
      />
    </MemoryRouter>,
  );
  return { onDownload, onDownloadFromServer };
}

describe('RecordDownloadModal file format persistence', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  test('restores the previously used format when the modal opens', () => {
    localStorage.setItem(LS_KEY, 'json');
    setup();
    expect(screen.getByLabelText<HTMLInputElement>('JSON').checked).toBe(true);
  });

  test('saves the format after a browser download', async () => {
    localStorage.setItem(LS_KEY, 'json');
    setup();

    await userEvent.click(screen.getByLabelText('CSV'));
    await userEvent.click(screen.getByRole('button', { name: 'Download' }));

    await waitFor(() => expect(saveFile).toHaveBeenCalled());
    expect(localStorage.getItem(LS_KEY)).toBe('csv');
  });

  /**
   * The regression this covers: downloads that run on the server closed the modal without persisting the
   * format, so reopening reverted to whatever the last browser download had saved.
   */
  test('saves the format after a server download', async () => {
    localStorage.setItem(LS_KEY, 'json');
    // more records exist than are loaded, which makes the server-side scope the default
    const { onDownloadFromServer } = setup({ totalRecordCount: 5000 });

    expect(screen.getByLabelText<HTMLInputElement>(/^All records/).checked).toBe(true);

    await userEvent.click(screen.getByLabelText('CSV'));
    await userEvent.click(screen.getByRole('button', { name: 'Download' }));

    expect(onDownloadFromServer).toHaveBeenCalledWith(expect.objectContaining({ fileFormat: 'csv' }));
    expect(localStorage.getItem(LS_KEY)).toBe('csv');
  });

  test('stays open and leaves the stored format alone when the user backs out of a server download', async () => {
    localStorage.setItem(LS_KEY, 'json');
    const onModalClose = vi.fn();
    const onDownloadFromServer = vi.fn().mockResolvedValue(false);
    setup({ totalRecordCount: 5000, onDownloadFromServer, onModalClose });

    await userEvent.click(screen.getByLabelText('CSV'));
    await userEvent.click(screen.getByRole('button', { name: 'Download' }));

    expect(onDownloadFromServer).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Download' }).disabled).toBe(false));
    expect(onModalClose).not.toHaveBeenCalled();
    expect(localStorage.getItem(LS_KEY)).toBe('json');
  });

  /**
   * The load template is only offered when the caller passes `loadTemplateOption`, so persisting it would leave
   * every other caller falling back to the first allowed format instead of the user's real preference.
   */
  test('leaves the stored format alone after a load template download', async () => {
    localStorage.setItem(LS_KEY, 'csv');
    setup({ loadTemplateOption: { sobject: 'Account' } });

    await userEvent.click(screen.getByLabelText('Load template (Excel)'));
    await userEvent.click(screen.getByRole('button', { name: 'Download' }));

    await waitFor(() => expect(saveFile).toHaveBeenCalled());
    expect(localStorage.getItem(LS_KEY)).toBe('csv');
  });

  /** The spreadsheet writer streams the file out as a Blob, which is handed to `saveFile` without being re-wrapped */
  test('saves an Excel download as a Blob', async () => {
    setup();

    await userEvent.click(screen.getByLabelText('Excel'));
    await userEvent.click(screen.getByRole('button', { name: 'Download' }));

    await waitFor(() => expect(saveFile).toHaveBeenCalled());
    const [fileData, fileNameWithExt] = saveFile.mock.calls[0];
    expect(fileData).toBeInstanceOf(Blob);
    expect(fileData.size).toBeGreaterThan(0);
    expect(fileNameWithExt).toMatch(/\.xlsx$/);
  });

  test('cancelling the modal while an Excel download is being built aborts it and saves nothing', async () => {
    // A build that only ends when its signal is aborted, the way a large workbook would look mid-write
    prepareExcelFile.mockImplementationOnce(
      (_data: unknown, _header: unknown, _sheetName: unknown, options?: { signal?: AbortSignal }) =>
        new Promise<Blob>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    setup();

    await userEvent.click(screen.getByLabelText('Excel'));
    await userEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(prepareExcelFile).toHaveBeenCalled());
    expect((screen.getByRole('button', { name: 'Download' }) as HTMLButtonElement).disabled).toBe(true);

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect((screen.getByRole('button', { name: 'Download' }) as HTMLButtonElement).disabled).toBe(false));
    expect(saveFile).not.toHaveBeenCalled();
    expect(screen.queryByText(/problem preparing your file download/)).toBeNull();
  });
});

/**
 * `requireBulkApi` used to be derived from the "bulk API with a warning" case, which is mutually exclusive with
 * the clean case - so a query the bulk API could handle losslessly was never forced onto it, and a large enough
 * download failed with `RangeError: Invalid string length` while the browser built the file.
 */
describe('RecordDownloadModal bulk API requirement', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  test('forces the bulk API and CSV for a bulk-eligible query above the record threshold', () => {
    localStorage.setItem(LS_KEY, 'xlsx');
    setup({ totalRecordCount: 600_000 });

    expect(screen.getByLabelText<HTMLInputElement>('Salesforce Bulk API').checked).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Standard').disabled).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('CSV').checked).toBe(true);
  });

  test('leaves the download method up to the user below the record threshold', () => {
    setup({ totalRecordCount: 10_000 });

    expect(screen.getByLabelText<HTMLInputElement>('Standard').checked).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Standard').disabled).toBe(false);
  });

  /** The Bulk API re-runs the whole query, so leaving it in effect for a subset uploaded every record instead */
  test('does not use the bulk API for selected records after it was chosen for all records', async () => {
    const { onDownloadFromServer } = setup({
      totalRecordCount: 600_000,
      selectedRecords: [records[0]],
      googleIntegrationEnabled: true,
      google_apiKey: 'key',
      google_appId: 'app',
      google_clientId: 'client',
    });
    await userEvent.click(screen.getByLabelText(/^All records/));
    expect(screen.getByLabelText<HTMLInputElement>('Salesforce Bulk API').checked).toBe(true);

    await userEvent.click(screen.getByLabelText(/^Selected records/));
    expect(screen.getByLabelText<HTMLInputElement>('Excel').disabled).toBe(false);
    await userEvent.click(screen.getByLabelText('Google Drive'));
    await userEvent.click(screen.getByRole('button', { name: 'Download' }));

    expect(onDownloadFromServer).toHaveBeenCalledWith(
      expect.objectContaining({ useBulkApi: false, hasAllRecords: true, recordsToInclude: [records[0]] }),
    );
  });
});

/**
 * Callers commonly pass a new `records`/`selectedRecords` array on every render (the query results grid reports its
 * selection as a fresh array), and the modal used to reset its state on each one - overwriting the filename mid-typing,
 * re-selecting the input, and turning every parent render into several extra commits.
 */
describe('RecordDownloadModal parent re-renders', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  function renderModal(onRender: ProfilerOnRenderCallback, selectedRecords: typeof records) {
    return (
      <MemoryRouter>
        <Profiler id="download-modal" onRender={onRender}>
          <RecordDownloadModal
            org={org}
            googleIntegrationEnabled={false}
            googleShowUpgradeToPro={false}
            google_apiKey=""
            google_appId=""
            google_clientId=""
            downloadModalOpen
            fields={['Id', 'Name']}
            records={[...records]}
            selectedRecords={selectedRecords}
            onModalClose={vi.fn()}
            onDownload={vi.fn()}
            onDownloadFromServer={vi.fn()}
          />
        </Profiler>
      </MemoryRouter>
    );
  }

  test('keeps the typed filename and the chosen records option when the caller passes new arrays', async () => {
    const onRender = vi.fn();
    const { rerender } = render(renderModal(onRender, [records[0]]));

    const fileNameInput = screen.getByLabelText<HTMLInputElement>(/Filename/);
    await userEvent.clear(fileNameInput);
    await userEvent.type(fileNameInput, 'my-file');
    await userEvent.click(screen.getByLabelText(/^All records/));

    onRender.mockClear();
    rerender(renderModal(onRender, [records[0]]));

    expect(fileNameInput.value).toBe('my-file');
    expect(screen.getByLabelText<HTMLInputElement>(/^All records/).checked).toBe(true);
    expect(onRender).toHaveBeenCalledTimes(1);
  });
});

describe('RecordDownloadModal filename Enter', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  // The modal opens with the filename input focused, so the keyup of the Enter that activated the
  // opening button lands in it — that keyup must not download
  test('downloads on Enter keydown in the filename input, never on the keyup alone', async () => {
    const { onDownload } = setup();
    const filename = document.getElementById('download-filename') as HTMLInputElement;

    fireEvent.keyUp(filename, { key: 'Enter' });
    expect(onDownload).not.toHaveBeenCalled();

    expect(fireEvent.keyDown(filename, { key: 'Enter' })).toBe(false);
    // The Excel build is async, so the download lands a tick after the keydown
    await waitFor(() => expect(onDownload).toHaveBeenCalledTimes(1));
  });

  test('an Enter that commits an IME conversion keeps typing instead of downloading', () => {
    const { onDownload } = setup();
    const filename = document.getElementById('download-filename') as HTMLInputElement;

    fireEvent.keyDown(filename, { key: 'Enter', isComposing: true });
    // Safari has already ended the composition by this keydown; only the IME keyCode still marks it
    fireEvent.keyDown(filename, { key: 'Enter', keyCode: 229 });

    expect(onDownload).not.toHaveBeenCalled();
  });
});
