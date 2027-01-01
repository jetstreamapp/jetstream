/**
 * A cell a spreadsheet would run as a formula. Leading quotes are part of the match so a value that already reads
 * as escaped (`'=1+1`) is escaped again, which lets `restoreFormula` always remove exactly one quote. Same rule as
 * `CSV_FORMULA_ESCAPE_REGEX` in `@jetstream/shared/utils`.
 */
const FORMULA_LEADING = /^'*[=+\-@\t\r]/;
const ESCAPED_FORMULA = /^'+[=+\-@\t\r]/;

/** Minimal RFC 4180 parser. Returns rows of cells, including the header row. */
export function parseCsv(input: string): string[][] {
  // Spreadsheets put a byte order mark in front of the first header when they save a file as UTF-8
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let cellStarted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
    } else if (char === '"' && !cell) {
      // A quote further into a cell is part of the text
      quoted = true;
      cellStarted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
      cellStarted = true;
    } else if (char === '\n' || (char === '\r' && text[i + 1] !== '\n')) {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      cellStarted = false;
    } else if (char !== '\r') {
      cell += char;
      cellStarted = true;
    }
  }
  if (cellStarted || cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) || text !== text.trim() ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(header: string[], rows: unknown[][]): string {
  return [header, ...rows].map((row) => row.map(escapeCsvCell).join(',')).join('\n') + '\n';
}

/** A leading quote stops spreadsheets from running a cell that starts with `=`, `+`, `-` or `@` as a formula */
export function neutralizeFormula(value: unknown): unknown {
  return typeof value === 'string' && FORMULA_LEADING.test(value) ? `'${value}` : value;
}

/** Undoes `neutralizeFormula` when a package is read back */
export function restoreFormula(value: string): string {
  return ESCAPED_FORMULA.test(value) ? value.slice(1) : value;
}
