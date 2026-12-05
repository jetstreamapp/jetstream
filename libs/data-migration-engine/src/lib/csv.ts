/** Characters that make a spreadsheet treat a cell as a formula */
const FORMULA_LEADING = /^[=+\-@\t\r]/;

/** Minimal RFC 4180 parser. Returns rows of cells, including the header row. */
export function parseCsv(text: string): string[][] {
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
    } else if (char === '"') {
      quoted = true;
      cellStarted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
      cellStarted = true;
    } else if (char === '\n') {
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
  return value.startsWith("'") && FORMULA_LEADING.test(value.slice(1)) ? value.slice(1) : value;
}
