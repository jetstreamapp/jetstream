import type { AddOrgError, SalesforceOrgUi } from '@jetstream/types';
import { openWorkbook, XlsxError } from '@jetstreamapp/simple-excel';
import JSZip from 'jszip';
import { inflateRawSync } from 'node:zlib';
import { tracker } from '../errorTracker';
import { setActiveFeatureFlags } from '../shared-feature-flag-utils';
import {
  addOrg,
  EXCEL_MAX_CELL_CHARS,
  EXCEL_MAX_ROWS,
  focusNextTabbableAfter,
  focusPreviousTabbableBefore,
  formatNumber,
  getAddOrgUrl,
  getExcelColumnWidths,
  getOrgType,
  getSkippedColumnsMessage,
  isExcelRowLimitError,
  openWorkbookForImport,
  parseFile,
  prepareExcelFile,
  reportSpreadsheetReadError,
  withMainThreadBreaks,
} from '../shared-ui-utils';

// These specs cover the new engine - the SheetJS path the flag falls back to has its own specs
setActiveFeatureFlags({ 'simple-excel-engine': true });

/** The first worksheet's XML out of a generated workbook (a minimal central-directory walk; the reader hides <cols>). */
async function readFirstSheetXml(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) {
    end--;
  }
  let offset = view.getUint32(end + 16, true);
  const decoder = new TextDecoder();
  while (view.getUint32(offset, true) === 0x02014b50) {
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if (name === 'xl/worksheets/sheet1.xml') {
      const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
      const data = bytes.subarray(dataStart, dataStart + compressedSize);
      return decoder.decode(method === 0 ? data : inflateRawSync(data));
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error('sheet1.xml not found');
}

/** Read a generated workbook back into array-of-array rows for the first sheet */
async function readBackRows(file: Blob, sheetName?: string): Promise<unknown[][]> {
  const workbook = await openWorkbook(file);
  try {
    const rows: unknown[][] = [];
    for await (const row of workbook.sheet(sheetName ?? 0).rows()) {
      rows.push(row);
    }
    return rows;
  } finally {
    await workbook.close();
  }
}

describe('prepareExcelFile', () => {
  it('writes one sheet per key with the header row first and the values typed', async () => {
    const file = await prepareExcelFile(
      {
        records: [
          { Id: 'rec-1', Amount: 1234.5, Active: true, When: new Date(2024, 1, 29, 13, 45, 0) },
          { Id: 'rec-2', Amount: null, Active: false, When: undefined },
        ],
      },
      { records: ['Id', 'Amount', 'Active', 'When'] },
    );

    expect(file.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const rows = await readBackRows(file, 'records');
    expect(rows[0]).toEqual(['Id', 'Amount', 'Active', 'When']);
    expect(rows[1]).toEqual(['rec-1', 1234.5, true, new Date(2024, 1, 29, 13, 45, 0)]);
    expect(rows[2]).toEqual(['rec-2', null, false]);
  });

  it('auto-detects the header from the first record and names the default sheet Records', async () => {
    const file = await prepareExcelFile([{ Id: 'rec-1', Name: 'Acme' }]);
    const workbook = await openWorkbook(file);
    expect(workbook.sheets.map(({ name }) => name)).toEqual(['Records']);
    await workbook.close();
    expect(await readBackRows(file)).toEqual([
      ['Id', 'Name'],
      ['rec-1', 'Acme'],
    ]);
  });

  it('writes array-of-array sheets as given, including blank rows', async () => {
    const file = await prepareExcelFile({ Account: [['Object Api Name', 'Account'], [], ['Reference Id', 'Name'], ['001', 'Acme']] });
    const rows: unknown[][] = [];
    const workbook = await openWorkbook(file);
    for await (const row of workbook.sheet('Account').rows({ blankRows: true })) {
      rows.push(row);
    }
    await workbook.close();
    expect(rows).toEqual([['Object Api Name', 'Account'], [], ['Reference Id', 'Name'], ['001', 'Acme']]);
  });

  it('JSON-stringifies object values that were not flattened', async () => {
    const file = await prepareExcelFile([{ Id: 'rec-1', Address: { city: 'Austin' } }], ['Id', 'Address']);
    const [, dataRow] = await readBackRows(file);
    expect(dataRow).toEqual(['rec-1', '{"city":"Austin"}']);
  });

  it('skips empty sheets but always writes at least one', async () => {
    const file = await prepareExcelFile({ records: [], subquery: [] });
    const workbook = await openWorkbook(file);
    expect(workbook.sheets.map(({ name }) => name)).toEqual(['Records']);
    await workbook.close();
  });

  it('sanitizes and de-duplicates sheet names', async () => {
    const file = await prepareExcelFile({ 'Bad:Name/With[Chars]': [{ a: 1 }], A_Very_Long_Custom_Object_Api_Name__c: [{ a: 1 }] });
    const workbook = await openWorkbook(file);
    expect(workbook.sheets.map(({ name }) => name)).toEqual(['Bad_Name_With_Chars_', 'A_Very_Long_Custom_Object_Api_N']);
    await workbook.close();
  });
});

describe('prepareExcelFile row limit', () => {
  // One shared row object keeps a million-row fixture cheap; the check runs before any row is read
  const ROW = { Id: 'rec-1' };
  const rowsWithHeaderAtLimit = (extraRows: number) => Array.from({ length: EXCEL_MAX_ROWS - 1 + extraRows }, () => ROW);

  it('rejects a sheet past the limit before writing any rows', async () => {
    const error = await prepareExcelFile(rowsWithHeaderAtLimit(1), ['Id']).catch((ex) => ex);

    expect(isExcelRowLimitError(error)).toBe(true);
    expect(error.message).toBe('The sheet has 1,048,577 rows, past the 1,048,576 rows a sheet can hold.');
  });

  it('names the oversized sheet in a multi-sheet workbook', async () => {
    const error = await prepareExcelFile({ Account: [{ Id: 'rec-1' }], Contact: rowsWithHeaderAtLimit(1) }).catch((ex) => ex);

    expect(isExcelRowLimitError(error)).toBe(true);
    expect(error.message).toBe('Sheet "Contact" has 1,048,577 rows, past the 1,048,576 rows a sheet can hold.');
  });

  it('does not count a header row for an array-of-arrays sheet', async () => {
    const tooBig = await prepareExcelFile({ Account: Array.from({ length: EXCEL_MAX_ROWS + 1 }, () => ['rec-1']) }).catch((ex) => ex);
    expect(isExcelRowLimitError(tooBig)).toBe(true);
    expect(tooBig.message).toContain('has 1,048,577 rows');
  });

  it('applies to the legacy engine too', async () => {
    setActiveFeatureFlags({ 'simple-excel-engine': false });
    try {
      const error = await prepareExcelFile(rowsWithHeaderAtLimit(1), ['Id']).catch((ex) => ex);
      expect(isExcelRowLimitError(error)).toBe(true);
    } finally {
      setActiveFeatureFlags({ 'simple-excel-engine': true });
    }
  });
});

describe('prepareExcelFile column widths', () => {
  it('sizes columns to the header and the sampled content, within bounds', async () => {
    const file = await prepareExcelFile(
      [
        { Id: '001Xx000003DGb2IAG', Name: 'Acme', Notes: 'x'.repeat(500), Active: true, When: new Date(2024, 1, 29) },
        { Id: '001Xx000003DGb3IAG', Name: 'A much longer account name here', Notes: 'short', Active: false, When: null },
      ],
      ['Id', 'Name', 'Notes', 'Active', 'When'],
    );
    const sheetXml = await readFirstSheetXml(file);
    const widths = [...sheetXml.matchAll(/<col min="(\d+)" max="\d+" width="([\d.]+)"/g)].map(([, min, width]) => [
      Number(min),
      Number(width),
    ]);
    expect(widths).toEqual([
      [1, 20], // 18-character Salesforce Id + 2
      [2, 33], // longest name + 2
      [3, 60], // 500-character note clamped
      [4, 8], // "Active" (6) + 2 = 8, the minimum
      [5, 21], // a date renders as yyyy-mm-dd hh:mm:ss (19) + 2
    ]);
  });

  it('uses the header as the floor and the longest line of a multi-line cell', () => {
    expect(getExcelColumnWidths(['External Id (for upsert)', 'X'], [['a', 'line one\nthe longest line here']])).toEqual([
      { width: 26 },
      { width: 23 },
    ]);
  });

  it('sizes array-of-array sheets from every sampled row', async () => {
    const file = await prepareExcelFile({
      Account: [
        ['Object Api Name', 'Account'],
        ['Operation', 'Insert'],
        ['External Id (for upsert)', ''],
      ],
    });
    const sheetXml = await readFirstSheetXml(file);
    expect(sheetXml).toContain('<col min="1" max="1" width="26"');
  });
});

describe('prepareExcelFile cell truncation', () => {
  it('truncates cells over the Excel limit to exactly EXCEL_MAX_CELL_CHARS', async () => {
    const oversized = 'x'.repeat(EXCEL_MAX_CELL_CHARS + 1000);

    const file = await prepareExcelFile([{ Id: 'rec-1', Description: oversized }], ['Id', 'Description']);

    const [, dataRow] = await readBackRows(file);
    const cell = dataRow[1] as string;
    expect(cell).toHaveLength(EXCEL_MAX_CELL_CHARS);
    expect(cell.endsWith('...(truncated)')).toBe(true);
  });

  it('passes through a cell of exactly EXCEL_MAX_CELL_CHARS untruncated', async () => {
    const atLimit = 'y'.repeat(EXCEL_MAX_CELL_CHARS);

    const file = await prepareExcelFile([{ Id: 'rec-1', Description: atLimit }], ['Id', 'Description']);

    const [, dataRow] = await readBackRows(file);
    expect(dataRow[1]).toBe(atLimit);
  });

  it('leaves non-string cells untouched', async () => {
    const file = await prepareExcelFile([{ Id: 'rec-1', Amount: 1234.5, Active: true }], ['Id', 'Amount', 'Active']);

    const [, dataRow] = await readBackRows(file);
    expect(dataRow).toEqual(['rec-1', 1234.5, true]);
  });

  it('truncates oversized cells in the multi-sheet (Record<string, any[]>) path', async () => {
    const oversized = 'z'.repeat(EXCEL_MAX_CELL_CHARS * 2);

    const file = await prepareExcelFile({ records: [{ Id: 'rec-1', Notes: oversized }] }, { records: ['Id', 'Notes'] });

    const [, dataRow] = await readBackRows(file, 'records');
    expect((dataRow[1] as string).length).toBe(EXCEL_MAX_CELL_CHARS);
  });

  it('reports the truncated cell count across every sheet so the user can be warned', async () => {
    const oversized = 'z'.repeat(EXCEL_MAX_CELL_CHARS * 2);
    const onCellsTruncated = vi.fn();

    await prepareExcelFile(
      {
        records: [
          { Id: 'rec-1', Notes: oversized },
          { Id: 'rec-2', Notes: 'short' },
        ],
        subquery: [{ Id: 'rec-3', Notes: oversized }],
      },
      { records: ['Id', 'Notes'], subquery: ['Id', 'Notes'] },
      undefined,
      { onCellsTruncated },
    );

    expect(onCellsTruncated).toHaveBeenCalledTimes(1);
    expect(onCellsTruncated).toHaveBeenCalledWith(2);
  });

  it('does not report truncation when every cell is within the limit', async () => {
    const onCellsTruncated = vi.fn();

    await prepareExcelFile([{ Id: 'rec-1', Description: 'short' }], ['Id', 'Description'], undefined, { onCellsTruncated });

    expect(onCellsTruncated).not.toHaveBeenCalled();
  });

  it('never mutates caller-owned rows', async () => {
    const untouchedRow = ['rec-1', 'short'];
    const truncatedRow = ['rec-2', 'x'.repeat(EXCEL_MAX_CELL_CHARS + 1)];
    const rows = [['Id', 'Description'], untouchedRow, truncatedRow];

    await prepareExcelFile({ records: rows });

    expect(rows[1]).toBe(untouchedRow);
    expect(truncatedRow[1]).toHaveLength(EXCEL_MAX_CELL_CHARS + 1);
  });
});

describe('parseFile with bytes', () => {
  const csvText = 'Id,Name\n001,Acme\n002,Globex\n';
  const utf8 = (text: string) => Uint8Array.from(Buffer.from(text, 'utf8'));

  it('routes UTF-8 csv bytes without an extension to the csv parser', async () => {
    const { data, headers } = await parseFile(utf8(csvText));
    expect(headers).toEqual(['Id', 'Name']);
    expect(data).toEqual([
      { Id: '001', Name: 'Acme' },
      { Id: '002', Name: 'Globex' },
    ]);
  });

  it('decodes a UTF-16 csv (byte-order mark first) the way Excel\'s "Unicode Text" save writes it', async () => {
    const utf16 = Uint8Array.from(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(csvText.replace(/,/g, '\t'), 'utf16le')]));
    const { data, headers } = await parseFile(utf16, { extension: '.tsv' });
    expect(headers).toEqual(['Id', 'Name']);
    expect(data[0]).toEqual({ Id: '001', Name: 'Acme' });
  });

  it('treats an empty file picked as csv as a csv with no rows', async () => {
    await expect(parseFile(new Uint8Array(0), { extension: '.csv' })).resolves.toEqual({ data: [], headers: [], errors: [] });
  });

  it('reports an empty file picked as xlsx as not a workbook', async () => {
    await expect(parseFile(new Uint8Array(0), { extension: '.xlsx' })).rejects.toThrow(/empty/i);
  });

  it('still opens a workbook picked with a csv extension when the bytes are a zip', async () => {
    const file = await prepareExcelFile([{ Id: '001', Name: 'Acme' }], ['Id', 'Name']);
    const { data } = await parseFile(new Uint8Array(await file.arrayBuffer()), { extension: '.csv' });
    expect(data).toEqual([{ Id: '001', Name: 'Acme' }]);
  });

  it('keeps non-ASCII UTF-8 csv bytes as UTF-8', async () => {
    const { data } = await parseFile(utf8('Id,Name\n001,Café 中文 🎉\n'), { extension: '.csv' });
    expect(data).toEqual([{ Id: '001', Name: 'Café 中文 🎉' }]);
  });

  it('decodes csv bytes that are not valid UTF-8 as Windows-1252, the way Excel for Windows saves a CSV', async () => {
    const windows1252 = Uint8Array.from([
      ...Buffer.from('Id,Name\n001,Caf', 'latin1'),
      0xe9,
      ...Buffer.from(' M', 'latin1'),
      0xfc,
      ...Buffer.from('ller\n', 'latin1'),
    ]);
    const { data } = await parseFile(windows1252, { extension: '.csv' });
    expect(data).toEqual([{ Id: '001', Name: 'Café Müller' }]);
  });
});

describe('parseFile with a workbook', () => {
  const workbookBytes = async (file: Blob) => new Uint8Array(await file.arrayBuffer());

  it('returns local wall-clock Dates, typed numbers and booleans, and text ids unchanged, in header order', async () => {
    const when = new Date(2024, 1, 29, 13, 45, 0);
    const header = ['Id', 'Code', 'Amount', 'Active', 'When'];
    const file = await prepareExcelFile([{ Id: '001000000000001AAA', Code: '00123', Amount: 1234.5, Active: true, When: when }], header);

    const { headers, data } = await parseFile(await workbookBytes(file));

    expect(headers).toEqual(header);
    expect(data).toEqual([{ Id: '001000000000001AAA', Code: '00123', Amount: 1234.5, Active: true, When: when }]);
    expect(data[0].When).toBeInstanceOf(Date);
  });

  it('reads absent cells as empty strings, and drops and counts columns with data but no header', async () => {
    const file = await prepareExcelFile({
      Sheet1: [
        ['Id', null, 'Name'],
        ['001', 'no header', null],
      ],
    });

    const { headers, data, skippedColumnCount } = await parseFile(await workbookBytes(file));

    expect(headers).toEqual(['Id', 'Name']);
    expect(data).toEqual([{ Id: '001', Name: '' }]);
    expect(skippedColumnCount).toBe(1);
  });

  it('finds the header row below blank rows at the top of the sheet', async () => {
    const file = await prepareExcelFile({
      Sheet1: [[], [null, null], ['Name', 'Phone'], ['Acme', '555-1234']],
    });

    const { headers, data, skippedColumnCount } = await parseFile(await workbookBytes(file));

    expect(headers).toEqual(['Name', 'Phone']);
    expect(data).toEqual([{ Name: 'Acme', Phone: '555-1234' }]);
    expect(skippedColumnCount).toBe(0);
  });

  it('drops a blank-header column that holds no data without counting it', async () => {
    const file = await prepareExcelFile({
      Sheet1: [
        ['Id', '', 'Name'],
        ['001', '  ', 'Acme'],
      ],
    });

    const { headers, data, skippedColumnCount } = await parseFile(await workbookBytes(file));

    expect(headers).toEqual(['Id', 'Name']);
    expect(data).toEqual([{ Id: '001', Name: 'Acme' }]);
    expect(skippedColumnCount).toBe(0);
  });

  it('counts columns with data to the right of the last header, alongside blank-header columns inside it', async () => {
    const trackerWarn = vi.spyOn(tracker, 'warn').mockImplementation(() => undefined);
    const file = await prepareExcelFile({
      Sheet1: [
        ['Id', null, 'Name'],
        ['001', 'inside', 'Acme', 'beyond 1', null, 'beyond 2'],
        ['002', null, 'Globex', 'beyond 1'],
      ],
    });

    const { headers, data, skippedColumnCount } = await parseFile(await workbookBytes(file));

    expect(headers).toEqual(['Id', 'Name']);
    expect(data).toEqual([
      { Id: '001', Name: 'Acme' },
      { Id: '002', Name: 'Globex' },
    ]);
    expect(skippedColumnCount).toBe(3);
    // The user is told about these columns, so they are not reported as damage
    expect(trackerWarn).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe('getSkippedColumnsMessage', () => {
  it('names one skipped column', () => {
    expect(getSkippedColumnsMessage(1)).toBe('1 column has data but no header and was skipped. Add a header in your file to load it.');
  });

  it('names several skipped columns', () => {
    expect(getSkippedColumnsMessage(3)).toBe('3 columns have data but no header and were skipped. Add a header in your file to load them.');
  });
});

describe('spreadsheet import error reporting', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports a workbook the reader could not open', async () => {
    const trackerError = vi.spyOn(tracker, 'error').mockImplementation(() => undefined);
    const file = await prepareExcelFile([{ Id: '001' }], ['Id']);
    const bytes = new Uint8Array(await file.arrayBuffer());

    await expect(parseFile(bytes.subarray(0, bytes.length - 40), { extension: '.xlsx' })).rejects.toThrow(/damaged or incomplete/);

    expect(trackerError).toHaveBeenCalledWith(
      'Spreadsheet import failed',
      expect.any(Error),
      expect.objectContaining({ operation: 'open', spreadsheetErrorCode: 'ZIP_TRUNCATED', byteLength: bytes.length - 40 }),
    );
  });

  it('does not report a file the user has to save in another format', async () => {
    const trackerError = vi.spyOn(tracker, 'error').mockImplementation(() => undefined);

    await expect(parseFile(new Uint8Array(0), { extension: '.xlsx' })).rejects.toThrow(/empty/i);

    expect(trackerError).not.toHaveBeenCalled();
  });

  it('reports a repaired cell the user is not told about, and passes every warning to the caller', async () => {
    const trackerWarn = vi.spyOn(tracker, 'warn').mockImplementation(() => undefined);
    const file = await prepareExcelFile([{ Id: '001', Name: 'Acme' }], ['Id', 'Name']);
    // The writer only emits inline strings, so B2 is turned into a shared-string cell in a workbook that has no table
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    const sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
    zip.file(
      'xl/worksheets/sheet1.xml',
      sheetXml.replace('<c r="B2" t="inlineStr"><is><t>Acme</t></is></c>', '<c r="B2" t="s"><v>0</v></c>'),
    );
    const damaged = await zip.generateAsync({ type: 'uint8array' });
    const onWarning = vi.fn();

    const workbook = await openWorkbookForImport(damaged, { onWarning });
    try {
      await workbook.sheet(0).toObjects();
    } finally {
      await workbook.close();
    }

    expect(trackerWarn).toHaveBeenCalledWith(
      'Spreadsheet import repaired a damaged cell',
      expect.objectContaining({ spreadsheetWarningCode: 'SHARED_STRINGS_MISSING', ref: 'B2' }),
    );
    expect(onWarning).toHaveBeenCalledWith(expect.objectContaining({ code: 'SHARED_STRINGS_MISSING' }));
  });

  it('does not report a sheet over the size cap, which the user is told to split', () => {
    const trackerError = vi.spyOn(tracker, 'error').mockImplementation(() => undefined);
    const error = new XlsxError('ZIP_BOMB', 'The part xl/worksheets/sheet1.xml declares 1482060772 bytes, more than the limit.', {
      part: 'xl/worksheets/sheet1.xml',
      declaredSize: 1482060772,
      maxInflatedBytes: 1073741824,
    });

    reportSpreadsheetReadError(error, { operation: 'read-sheet' });

    expect(trackerError).not.toHaveBeenCalled();
  });

  it('still reports a part that inflates past its declared size', () => {
    const trackerError = vi.spyOn(tracker, 'error').mockImplementation(() => undefined);
    const error = new XlsxError('ZIP_BOMB', 'The part xl/worksheets/sheet1.xml inflates well past the 1000 bytes it declares.', {
      part: 'xl/worksheets/sheet1.xml',
      declaredSize: 1000,
    });

    reportSpreadsheetReadError(error, { operation: 'read-sheet' });

    expect(trackerError).toHaveBeenCalledWith('Spreadsheet import failed', error, {
      operation: 'read-sheet',
      spreadsheetErrorCode: 'ZIP_BOMB',
    });
  });

  it('reports failures that are not classified engine errors', () => {
    const trackerError = vi.spyOn(tracker, 'error').mockImplementation(() => undefined);
    const error = new TypeError('Cannot read properties of undefined');

    reportSpreadsheetReadError(error, { operation: 'open' });

    expect(trackerError).toHaveBeenCalledWith('Spreadsheet import failed', error, { operation: 'open', spreadsheetErrorCode: undefined });
  });
});

describe('withMainThreadBreaks', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('yields every row in order', async () => {
    const rows: number[] = [];
    for await (const row of withMainThreadBreaks([1, 2, 3])) {
      rows.push(row);
    }
    expect(rows).toEqual([1, 2, 3]);
  });

  it('lets queued tasks run while rows are still being consumed', async () => {
    // Every row looks like it took longer than the break interval, so each one hands the thread back
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 1_000));
    const events: string[] = [];
    setImmediate(() => events.push('queued task'));

    for await (const row of withMainThreadBreaks([1, 2, 3, 4, 5])) {
      events.push(`row ${row}`);
    }

    expect(events.indexOf('queued task')).toBeGreaterThan(-1);
    expect(events.indexOf('queued task')).toBeLessThan(events.indexOf('row 5'));
  });
});

describe('formatNumber', () => {
  it('formats whole numbers with thousands separators', () => {
    expect(formatNumber(1234)).toBe('1,234');
    expect(formatNumber(1234567)).toBe('1,234,567');
  });

  it('returns "0" for zero, undefined, or NaN', () => {
    expect(formatNumber(0)).toBe('0');
    expect(formatNumber(undefined)).toBe('0');
    expect(formatNumber(NaN)).toBe('0');
  });

  it('handles small and negative numbers', () => {
    expect(formatNumber(7)).toBe('7');
    expect(formatNumber(-1234)).toBe('-1,234');
  });

  it('truncates fractional input to whole-number display (legacy behavior)', () => {
    // Previous numeral('0,0') behavior rounded; Intl.NumberFormat default also rounds for integer-only formatting.
    expect(formatNumber(1234.4)).toBe('1,234');
    expect(formatNumber(1234.6)).toBe('1,235');
  });
});

describe('focusNextTabbableAfter', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  function setup(html: string) {
    document.body.innerHTML = html;
    return document.getElementById('editor') as HTMLElement;
  }

  it('moves focus to the first tabbable element after the widget', () => {
    const editor = setup(`
      <div id="editor"><button id="inside">inside</button></div>
      <button id="after">after</button>
    `);

    expect(focusNextTabbableAfter(editor)).toBe(true);
    expect(document.activeElement?.id).toBe('after');
  });

  it('skips tabbables inside the widget so a code editor cannot trap focus in itself', () => {
    const editor = setup(`
      <button id="before">before</button>
      <div id="editor"><textarea id="inside"></textarea></div>
      <a id="after" href="#x">after</a>
    `);

    focusNextTabbableAfter(editor);
    expect(document.activeElement?.id).toBe('after');
  });

  it('ignores disabled and tabindex=-1 candidates', () => {
    const editor = setup(`
      <div id="editor"></div>
      <button id="disabled" disabled>nope</button>
      <div id="programmatic" tabindex="-1">nope</div>
      <button id="after">after</button>
    `);

    focusNextTabbableAfter(editor);
    expect(document.activeElement?.id).toBe('after');
  });

  it('reports when there is nothing after it rather than dropping focus to the body', () => {
    const editor = setup(`
      <button id="before">before</button>
      <div id="editor"></div>
    `);
    const before = document.getElementById('before') as HTMLElement;
    before.focus();

    expect(focusNextTabbableAfter(editor)).toBe(false);
    expect(document.activeElement).toBe(before);
  });

  it('is a no-op without an element', () => {
    expect(focusNextTabbableAfter(null)).toBe(false);
  });
});

describe('focusPreviousTabbableBefore', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('moves focus to the NEAREST tabbable before the widget, not the first on the page', () => {
    document.body.innerHTML = `
      <button id="far">far</button>
      <button id="near">near</button>
      <div id="editor"><textarea id="inside"></textarea></div>
      <button id="after">after</button>
    `;

    expect(focusPreviousTabbableBefore(document.getElementById('editor'))).toBe(true);
    expect(document.activeElement?.id).toBe('near');
  });

  it('skips tabbables inside the widget', () => {
    document.body.innerHTML = `
      <button id="before">before</button>
      <div id="editor"><button id="inside">inside</button></div>
    `;

    focusPreviousTabbableBefore(document.getElementById('editor'));
    expect(document.activeElement?.id).toBe('before');
  });

  it('reports when there is nothing before it', () => {
    document.body.innerHTML = `<div id="editor"></div><button id="after">after</button>`;
    expect(focusPreviousTabbableBefore(document.getElementById('editor'))).toBe(false);
  });
});

describe('getOrgType', () => {
  const buildOrg = (org: Partial<SalesforceOrgUi>) =>
    ({ uniqueId: '00D-005', instanceUrl: 'https://acme.my.salesforce.com', ...org }) as SalesforceOrgUi;

  it('tells a scratch org apart from a sandbox by its My Domain host', () => {
    expect(getOrgType(buildOrg({ orgIsSandbox: true, instanceUrl: 'https://speed-computing-9099-dev-ed.scratch.my.salesforce.com' }))).toBe(
      'Scratch',
    );
    expect(getOrgType(buildOrg({ orgIsSandbox: true, instanceUrl: 'https://acme--uat.sandbox.my.salesforce.com' }))).toBe('Sandbox');
  });

  it('reports production and developer edition orgs', () => {
    expect(getOrgType(buildOrg({ orgOrganizationType: 'Developer Edition' }))).toBe('Developer');
    expect(getOrgType(buildOrg({ orgOrganizationType: 'Enterprise Edition' }))).toBe('Production');
    expect(getOrgType(null)).toBeUndefined();
  });
});

describe('getAddOrgUrl', () => {
  const baseOptions = { serverUrl: 'https://getjetstream.app', loginUrl: 'https://login.salesforce.com' };

  it('sends the chosen oauth client', () => {
    const url = getAddOrgUrl({ ...baseOptions, oauthClient: 'ECA' }, 'https://getjetstream.app');
    expect(url.searchParams.get('oauthClient')).toBe('ECA');
    expect(getAddOrgUrl({ ...baseOptions, oauthClient: 'CONNECTED_APP' }, 'https://x').searchParams.get('oauthClient')).toBe(
      'CONNECTED_APP',
    );
  });

  it('leaves the oauth client out when none was chosen, so the server uses the connected app', () => {
    const url = getAddOrgUrl(baseOptions, 'https://getjetstream.app');
    expect(url.searchParams.has('oauthClient')).toBe(false);
    expect(url.pathname).toBe('/oauth/sfdc/auth');
    expect(url.searchParams.get('loginUrl')).toBe('https://login.salesforce.com');
    expect(url.searchParams.get('clientUrl')).toBe('https://getjetstream.app');
  });
});

describe('addOrg popup errors', () => {
  const options = { serverUrl: 'https://getjetstream.app', loginUrl: 'https://login.salesforce.com', oauthClient: 'ECA' as const };

  function startAddOrg(onError?: (error: AddOrgError) => void) {
    const popupWindow = { close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(popupWindow as unknown as Window);
    const addEventListenerSpy = vi.spyOn(window, 'addEventListener');
    addOrg(options, vi.fn(), onError);
    const listener = addEventListenerSpy.mock.calls.filter(([type]) => type === 'message').at(-1)?.[1] as (event: unknown) => void;
    function postFromPopup(payload: unknown) {
      listener({ origin: 'https://getjetstream.app', source: popupWindow, data: JSON.stringify(payload) });
    }
    return { popupWindow, postFromPopup };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['app_not_installed', 'eca_unavailable'])('closes the popup on %s when the caller handles the error', (error) => {
    const onError = vi.fn();
    const { popupWindow, postFromPopup } = startAddOrg(onError);
    postFromPopup({ error, oauthClient: 'ECA' });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ error, oauthClient: 'ECA' }));
    expect(popupWindow.close).toHaveBeenCalled();
  });

  it('keeps the popup open when nothing handles the error, since the popup is the only explanation', () => {
    const { popupWindow, postFromPopup } = startAddOrg();
    postFromPopup({ error: 'app_not_installed', oauthClient: 'ECA' });
    expect(popupWindow.close).not.toHaveBeenCalled();
  });

  it('keeps the popup open for errors only the popup explains', () => {
    const onError = vi.fn();
    const { popupWindow, postFromPopup } = startAddOrg(onError);
    postFromPopup({ error: 'access_denied' });
    expect(onError).not.toHaveBeenCalled();
    expect(popupWindow.close).not.toHaveBeenCalled();
  });

  it('keeps the popup open when the connected app is refused, since there is no other app for the caller to offer', () => {
    const onError = vi.fn();
    const { popupWindow, postFromPopup } = startAddOrg(onError);
    postFromPopup({ error: 'app_not_installed', oauthClient: 'CONNECTED_APP' });
    expect(onError).not.toHaveBeenCalled();
    expect(popupWindow.close).not.toHaveBeenCalled();
  });
});
