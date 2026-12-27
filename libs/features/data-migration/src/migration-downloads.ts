import type { MigrationController, PackageReader, PackageWriter, VerifyResult } from '@jetstream/data-migration-engine';
import { toResultRow } from '@jetstream/data-migration-engine';
import JSZip from 'jszip';
import { toGridValue } from './MigrationGrid';

/** Above this, one spreadsheet is too large to build in the browser, so the results are split into CSV files in a zip */
const MAX_RESULT_ROWS_IN_ONE_FILE = 250_000;

export const RESULT_COLUMNS = ['Object', 'Source Id', 'Name', 'Status', 'Target Id', 'Matched on', 'Error code', 'Error', 'Notes'];

/** What the download modal is given: rows it can save in the format the user picks, or a finished zip */
export type MigrationDownload =
  | { kind: 'rows'; title: string; fileNameParts: string[]; header: string[]; rows: Record<string, string>[] }
  | { kind: 'zip'; title: string; fileNameParts: string[]; blob: Blob };

export function toFileNamePart(name: string) {
  return (
    name
      .replace(/[^a-z0-9-_ ]/gi, '')
      .trim()
      .replace(/\s+/g, '-')
      .toLowerCase() || 'migration'
  );
}

class ZipWriter implements PackageWriter {
  zip = new JSZip();

  async writeText(name: string, text: string) {
    this.zip.file(name, text);
  }

  toBlob() {
    return this.zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  }
}

/** Everything that was read, as a zip of CSV files the user can edit and load into any org */
export async function preparePackageDownload(controller: MigrationController, name: string): Promise<MigrationDownload> {
  const writer = new ZipWriter();
  await controller.exportPackage(writer);
  await controller.exportResults(writer);
  return { kind: 'zip', title: 'Download package', fileNameParts: [toFileNamePart(name), 'package'], blob: await writer.toBlob() };
}

/** One row per record with what happened to it */
export async function prepareResultsDownload(
  controller: MigrationController,
  name: string,
  recordCount: number,
  stateLabels: Record<string, string>,
): Promise<MigrationDownload> {
  const fileNameParts = [toFileNamePart(name), 'results'];
  if (recordCount > MAX_RESULT_ROWS_IN_ONE_FILE) {
    const writer = new ZipWriter();
    await controller.exportResults(writer, 'results.csv');
    return { kind: 'zip', title: 'Download results', fileNameParts, blob: await writer.toBlob() };
  }
  const [object, sourceId, recordName, state, targetId, matchedBy, errorCode, errorMessage, notes] = RESULT_COLUMNS;
  const rows: Record<string, string>[] = [];
  await controller.ledger.iterateRecords({}, async (page) => {
    page.forEach((row) => {
      const result = toResultRow(row);
      rows.push({
        [object]: result.sobject,
        [sourceId]: result.sourceId,
        [recordName]: result.name,
        [state]: stateLabels[result.state] ?? result.state,
        [targetId]: result.targetId,
        [matchedBy]: result.matchedBy,
        [errorCode]: result.errorCode,
        [errorMessage]: result.errorMessage,
        [notes]: result.notes,
      });
    });
  });
  return { kind: 'rows', title: 'Download results', fileNameParts, header: RESULT_COLUMNS, rows };
}

/** Every record that is gone and every value that differs from what was written */
export function prepareVerifyDownload({ missingRecords, mismatches }: VerifyResult, name: string): MigrationDownload {
  const header = ['Object', 'Result', 'Field', 'Name', 'Source Id', 'Target Id', 'Written value', 'Current value'];
  return {
    kind: 'rows',
    title: 'Download differences',
    fileNameParts: [toFileNamePart(name), 'differences'],
    header,
    rows: [
      ...missingRecords.map(({ sobject, sourceId, targetId, name: recordName }) => ({
        Object: sobject,
        Result: 'Record missing',
        Field: '',
        Name: recordName,
        'Source Id': sourceId,
        'Target Id': targetId,
        'Written value': '',
        'Current value': '',
      })),
      ...mismatches.map(({ sobject, field, sourceId, targetId, expected, actual }) => ({
        Object: sobject,
        Result: 'Value different',
        Field: field,
        Name: '',
        'Source Id': sourceId,
        'Target Id': targetId ?? '',
        'Written value': toGridValue(expected),
        'Current value': toGridValue(actual),
      })),
    ],
  };
}

export async function readPackageZip(file: File): Promise<PackageReader> {
  const zip = await JSZip.loadAsync(file);
  // A zip made by compressing the folder, rather than its contents, has everything one level down
  const manifestPath = Object.keys(zip.files).find((path) => path === 'manifest.json' || path.endsWith('/manifest.json'));
  const prefix = manifestPath ? manifestPath.slice(0, -'manifest.json'.length) : '';
  return {
    readText: async (name) => {
      const entry = zip.file(`${prefix}${name}`);
      return entry ? entry.async('string') : null;
    },
  };
}
