import { coerceCsvValue } from './adapters/rest-org-client';
import type { EngineContext } from './context';
import { neutralizeFormula, parseCsv, restoreFormula, toCsv } from './csv';
import { addFieldStats, MigrationLimitError } from './extract';
import { withTargetOrg } from './fixed-targets';
import { maskRecord } from './mask';
import { getLostOutcomeMessage, getPossibleMatches } from './own-decisions';
import type { DescribeMap } from './plan';
import { CONTACT_IDENTITY_FIELDS, createIdentityHider } from './resolve';
import { slimDescribe } from './snapshot';
import { getKeyPrefix, hasValidIdSuffix, looksLikeId, to15, to18 } from './soql';
import { createResultHider, getPendingMasks, getStoredMasks, isOutcomeLost } from './stored-fields';
import type { LedgerRecord, LedgerReference, MigrationRecipe, ObjectStats, SfRecord } from './types';

export const PACKAGE_FORMAT = 'jetstream-migration-package';
export const PACKAGE_MANIFEST_FILE = 'manifest.json';
const REFERENCES_FILE = '_references.csv';
const DESCRIBES_FILE = '_describes.json';
const RESULTS_FILE = '_results.csv';
const ROWS_PER_FILE = 50_000;
const STAGING_CHUNK_RECORDS = 2000;
const REFERENCE_IDENTITY_COLUMNS = [
  'Name',
  'Username',
  'Email',
  'FederationIdentifier',
  'EmployeeNumber',
  'DeveloperName',
  'Type',
  'SobjectType',
  'NamespacePrefix',
  'IsStandard',
  'ProductCode',
  'CurrencyIsoCode',
  'PricebookName',
  'PricebookIsStandard',
];
/** Left out of a package when contact details are masked. The name stays, so a person can still tell who is meant. */
const CONTACT_IDENTITY_COLUMNS = new Set(CONTACT_IDENTITY_FIELDS);
const BOOLEAN_IDENTITY_COLUMNS = new Set(['IsStandard', 'PricebookIsStandard']);
const MAX_PROBLEMS_LISTED = 20;

export interface PackageManifest {
  format: typeof PACKAGE_FORMAT;
  version: 1;
  createdAt: string;
  source: { orgId: string; label: string; sandboxName?: string | null; isSandbox?: boolean | null } | null;
  /** Ties packages without a source org to the history of the package they were made from */
  historyKey?: string;
  recipe: MigrationRecipe;
  keyPrefixes: Record<string, string>;
  objects: Record<string, { files: string[]; count: number; fields: string[] }>;
  references: number;
}

/** Where a package is written to: a zip in memory, a folder on disk, a test double */
export interface PackageWriter {
  writeText(name: string, text: string): Promise<void>;
}

export interface PackageReader {
  /** Null when the file is not in the package */
  readText(name: string): Promise<string | null>;
}

const README = `Jetstream data migration package
================================

This is the file you get from "Download package" in a migration.

Each object has one or more CSV files. A large object is split: Account.csv, Account.2.csv and so on. The
Id column holds the record's Id in the org the data came from; it is only used to tie records together and is never
written to the target org.

You can edit this package before loading it:
- Change any value.
- Delete rows you do not want.
- Add rows. Give each new row any unique text in the Id column, and use that same text in the lookup columns of
  other rows that should point at it.
- Delete a column to leave that field out. Keep the Id column.
- In _references.csv, type a record Id from the target org in the TargetId column to choose what a reference
  points at. Leave it empty to match the record automatically.

If email and phone fields were masked, _references.csv has no email, username, federation Id or employee number for
users. Set TargetId for the users to keep, or choose them after the package is loaded.

Cells that start with =, +, - or @ carry a leading apostrophe so spreadsheet programs do not run them as formulas.
It is removed again when the package is loaded.

Loading this package into the same org again updates the records it created before, as long as that is done in the same
browser. Rows you added yourself are not recognized and are inserted again.

To load it, open Data Migration in Jetstream and select "Load package".
`;

/**
 * Writes everything a run staged as a portable package: one CSV per object, the outside references with what
 * identifies them, the recipe and enough metadata to load it into any org without the source org connected.
 */
export async function exportPackage(context: EngineContext, writer: PackageWriter): Promise<PackageManifest> {
  const { plan, ledger, staging, recipe, sourceInfo, sourceDescribes } = context;
  const manifest: PackageManifest = {
    format: PACKAGE_FORMAT,
    version: 1,
    createdAt: new Date().toISOString(),
    // The label of an org can be the username, which is often an email address
    source: sourceInfo
      ? {
          orgId: sourceInfo.orgId,
          label: recipe.options.maskContactDetails ? (sourceInfo.sandboxName ?? 'Source org') : sourceInfo.label,
          sandboxName: sourceInfo.sandboxName,
          isSandbox: sourceInfo.isSandbox,
        }
      : null,
    ...(!sourceInfo && context.sourceOrgId ? { historyKey: context.sourceOrgId } : {}),
    recipe: withTargetOrg(recipe, context.targetInfo.orgId),
    keyPrefixes: plan.keyPrefixes,
    objects: {},
    references: 0,
  };

  const { readFields, masked } = (await ledger.getRun()).extract;
  for (const sobject of plan.order) {
    // A field that was not read is not part of the package. A column without values would be taken for empty values.
    const fields = plan.objects[sobject].queryFields.filter(
      (fieldName) => !readFields?.[sobject] || readFields[sobject].includes(fieldName),
    );
    const entry: PackageManifest['objects'][string] = { files: [], count: 0, fields };
    manifest.objects[sobject] = entry;
    // A mask chosen after writing started is not applied to what is stored
    const pendingMasks = getPendingMasks(plan.objects[sobject], masked?.[sobject]);
    let rows: unknown[][] = [];
    const flush = async () => {
      if (!rows.length) {
        return;
      }
      const name = `${sobject}${entry.files.length ? `.${entry.files.length + 1}` : ''}.csv`;
      await writer.writeText(name, toCsv(fields, rows));
      entry.files.push(name);
      rows = [];
    };
    for (const chunk of await staging.listChunks('source', sobject)) {
      const records = await staging.readChunk('source', sobject, chunk);
      // A chunk left behind by an interrupted extract has no ledger rows and is not part of the run
      const staged = await ledger.getRecords(records.map(({ Id }) => Id));
      records.forEach((storedRecord, i) => {
        if (staged[i]?.chunk === chunk) {
          const record = { ...storedRecord };
          if (pendingMasks) {
            maskRecord(sobject, pendingMasks, record);
          }
          // An Id that was typed keeps its short form, so it is not taken for one Salesforce gave the next time
          const { hasTypedId } = staged[i];
          rows.push(
            fields.map((fieldName) =>
              neutralizeFormula(fieldName === 'Id' && hasTypedId && hasValidIdSuffix(record.Id) ? to15(record.Id) : record[fieldName]),
            ),
          );
          entry.count++;
        }
      });
      if (rows.length >= ROWS_PER_FILE) {
        await flush();
      }
      context.progress({ step: 'export', sobject, done: entry.count });
    }
    await flush();
  }

  const referenceRows: unknown[][] = [];
  const { maskContactDetails } = recipe.options;
  const hideIdentity = createIdentityHider(context);
  await ledger.iterateReferences({}, async (storedReferences) => {
    const references = await Promise.all(storedReferences.map(hideIdentity));
    references.forEach(({ sourceId, sobject, targetId, method, state, identity, usedBy }) => {
      referenceRows.push(
        [
          sourceId,
          sobject,
          method === 'override' ? targetId : '',
          state,
          ...REFERENCE_IDENTITY_COLUMNS.map((column) =>
            maskContactDetails && CONTACT_IDENTITY_COLUMNS.has(column) ? '' : identity[column],
          ),
          Object.entries(usedBy)
            .map(([field, count]) => `${field} (${count})`)
            .join('; '),
        ].map(neutralizeFormula),
      );
    });
  });
  manifest.references = referenceRows.length;
  await writer.writeText(
    REFERENCES_FILE,
    toCsv(['SourceId', 'Object', 'TargetId', 'State', ...REFERENCE_IDENTITY_COLUMNS, 'UsedBy'], referenceRows),
  );
  await writer.writeText(
    DESCRIBES_FILE,
    JSON.stringify(Object.fromEntries(plan.order.map((sobject) => [sobject, slimDescribe(sourceDescribes[sobject])]))),
  );
  await writer.writeText('README.txt', README);
  await writer.writeText(PACKAGE_MANIFEST_FILE, JSON.stringify(manifest, null, 2));
  return manifest;
}

/** What a results file says about one record, the same whichever format it is saved in */
export function toResultRow(row: LedgerRecord) {
  const lostMessage = isOutcomeLost(row) ? getLostOutcomeMessage(row) : '';
  const possibleMatches = lostMessage ? getPossibleMatches(row) : [];
  const errorMessage = row.error?.message ?? (row.state === 'skipped' ? lostMessage : '');
  return {
    sobject: row.sobject,
    sourceId: row.sourceId,
    name: row.name ?? '',
    state: row.state,
    targetId: row.targetId ?? '',
    matchedBy: row.matchedBy ?? '',
    errorCode: row.error?.code ?? '',
    errorMessage,
    notes: [
      ...(lostMessage && lostMessage !== errorMessage ? [lostMessage] : []),
      ...(possibleMatches.length ? [`Possible match: ${possibleMatches.join(', ')}`] : []),
      ...(row.droppedLookups ?? []),
      ...(row.patchError ? [`Lookup update failed: ${row.patchError.message}`] : []),
    ].join('; '),
  };
}

export type ResultRow = ReturnType<typeof toResultRow>;

/** The rows of a results file, whichever format it is saved in, without values that were excluded or masked since */
export async function iterateResults(context: EngineContext, onPage: (rows: ResultRow[]) => Promise<void>): Promise<void> {
  const hideValues = await createResultHider(context);
  await context.ledger.iterateRecords({}, async (page) => onPage((await hideValues(page)).map(toResultRow)));
}

/** One row per record with what happened to it. Written in parts so a large run never builds one huge string. */
export async function exportResults(context: EngineContext, writer: PackageWriter, baseName = RESULTS_FILE): Promise<number> {
  const header = ['Object', 'SourceId', 'Name', 'State', 'TargetId', 'MatchedBy', 'ErrorCode', 'ErrorMessage', 'Notes'];
  let part = 0;
  let total = 0;
  let rows: unknown[][] = [];
  const flush = async () => {
    if (rows.length || !part) {
      part++;
      await writer.writeText(part === 1 ? baseName : baseName.replace(/\.csv$/, `.${part}.csv`), toCsv(header, rows));
      rows = [];
    }
  };
  await iterateResults(context, async (page) => {
    page.forEach(({ sobject, sourceId, name, state, targetId, matchedBy, errorCode, errorMessage, notes }) => {
      rows.push([sobject, sourceId, name, state, targetId, matchedBy, errorCode, errorMessage, notes].map(neutralizeFormula));
    });
    total += page.length;
    if (rows.length >= ROWS_PER_FILE) {
      await flush();
    }
  });
  await flush();
  return total;
}

/** Spreadsheets and people write booleans in several ways. Undefined when the text could mean anything. */
function parseBoolean(text: string): boolean | null | undefined {
  const value = text.trim().toLowerCase();
  if (!value) {
    return null;
  }
  if (['true', 'yes', '1'].includes(value)) {
    return true;
  }
  return ['false', 'no', '0'].includes(value) ? false : undefined;
}

export async function readPackageManifest(reader: PackageReader): Promise<{ manifest: PackageManifest; sourceDescribes: DescribeMap }> {
  const manifestText = await reader.readText(PACKAGE_MANIFEST_FILE);
  if (!manifestText) {
    throw new Error('This is not a Jetstream migration package: manifest.json is missing');
  }
  const manifest = JSON.parse(manifestText) as PackageManifest;
  if (manifest.format !== PACKAGE_FORMAT || manifest.version !== 1) {
    throw new Error('This package was made by a newer version of Jetstream, or is not a migration package');
  }
  const describesText = await reader.readText(DESCRIBES_FILE);
  if (!describesText) {
    throw new Error('The package is incomplete: _describes.json is missing');
  }
  return { manifest, sourceDescribes: JSON.parse(describesText) as DescribeMap };
}

function getFieldTypes(describe: DescribeMap[string] | undefined) {
  return new Map<string, string>(describe?.fields.map(({ name, type }) => [name, type]) ?? []);
}

/** The 18 character form for a real Id, so rows and lookups that spell it differently still find each other */
function normalizeId(value: string) {
  return looksLikeId(value) ? to18(value) : value;
}

/** The rows of one CSV file that have any value, numbered the way a spreadsheet shows them with the header as row 1 */
async function readRecordFile(reader: PackageReader, file: string) {
  const text = await reader.readText(file);
  if (text === null) {
    throw new Error(`The package is incomplete: ${file} is missing`);
  }
  const [headerRow = [], ...dataRows] = parseCsv(text);
  const header = headerRow.map((cell) => cell.trim());
  if (!header.includes('Id')) {
    throw new Error(`${file} has no Id column`);
  }
  const rows = dataRows
    .map((row, i) => ({ rowNumber: i + 2, cells: header.map((_, column) => restoreFormula(row[column] ?? '')) }))
    .filter(({ cells }) => cells.some((cell) => cell.trim()));
  return { header, rows };
}

/** The Ids of an object's rows, without storing anything */
export async function readPackageRecordIds(reader: PackageReader, manifest: PackageManifest, sobject: string): Promise<string[]> {
  const output: string[] = [];
  for (const file of manifest.objects[sobject].files) {
    const { header, rows } = await readRecordFile(reader, file);
    const idColumn = header.indexOf('Id');
    rows.forEach(({ cells }) => output.push(normalizeId(cells[idColumn])));
  }
  return output;
}

/** A checkbox value that is neither true nor false comes out undefined */
function toRecord(header: string[], cells: string[], fieldTypes: Map<string, string>): SfRecord {
  const record: SfRecord = {};
  header.forEach((fieldName, i) => {
    const type = fieldTypes.get(fieldName);
    if (type === 'boolean') {
      record[fieldName] = parseBoolean(cells[i]);
    } else if (cells[i] && (fieldName === 'Id' || type === 'reference')) {
      record[fieldName] = normalizeId(cells[i]);
    } else {
      record[fieldName] = coerceCsvValue(cells[i], type);
    }
  });
  return record;
}

async function readReferences(reader: PackageReader, manifest: PackageManifest, recordIds: Set<string>) {
  const references = new Map<string, LedgerReference>();
  const [header = [], ...rows] = parseCsv((await reader.readText(REFERENCES_FILE)) ?? '');
  const column = (name: string) => header.indexOf(name);
  rows.forEach((cells) => {
    const row = cells.map(restoreFormula);
    const sourceId = normalizeId(row[column('SourceId')] ?? '');
    if (!sourceId || recordIds.has(sourceId)) {
      return;
    }
    const identity: Record<string, unknown> = {};
    REFERENCE_IDENTITY_COLUMNS.forEach((name) => {
      const value = row[column(name)] ?? '';
      if (value !== '') {
        identity[name] = BOOLEAN_IDENTITY_COLUMNS.has(name) ? parseBoolean(value) === true : value;
      }
    });
    const targetId = (row[column('TargetId')] ?? '').trim();
    references.set(sourceId, {
      sourceId,
      sobject: row[column('Object')] || manifest.keyPrefixes[getKeyPrefix(sourceId)] || 'Unknown',
      identity,
      targetId: looksLikeId(targetId) ? targetId : null,
      method: looksLikeId(targetId) ? 'override' : 'none',
      matchedBy: looksLikeId(targetId) ? 'Set in the package' : undefined,
      state: looksLikeId(targetId) ? 'resolved' : 'unresolved',
      usedBy: {},
    });
  });
  return references;
}

/**
 * Package -> staging. Takes the place of reading from a source org: the rows become staged records with ledger
 * rows, and the references are stored with what identifies them so they can be found in whichever org is the target.
 */
export async function stagePackage(
  { ledger, staging, sourceDescribes, recipe, plan }: Pick<EngineContext, 'ledger' | 'staging' | 'sourceDescribes' | 'recipe' | 'plan'>,
  reader: PackageReader,
  manifest: PackageManifest,
  onProgress?: (sobject: string, done: number) => void,
): Promise<void> {
  const { maxRecords } = recipe.options;
  let totalRows = 0;
  const seenIds = new Set<string>();
  const problems: string[] = [];
  let problemCount = 0;
  const report = (file: string, rowNumber: number, message: string) => {
    problemCount++;
    if (problems.length < MAX_PROBLEMS_LISTED) {
      problems.push(`${file}, row ${rowNumber.toLocaleString()}: ${message}`);
    }
  };
  /** The columns every file of an object has. A column someone removed must not be taken for a field without values. */
  const readFields: Record<string, string[]> = {};

  // Everything is checked before anything is stored, so a package with a problem leaves nothing behind
  for (const [sobject, { files }] of Object.entries(manifest.objects)) {
    const fieldTypes = getFieldTypes(sourceDescribes[sobject]);
    for (const file of files) {
      const { header, rows } = await readRecordFile(reader, file);
      readFields[sobject] = readFields[sobject]?.filter((fieldName) => header.includes(fieldName)) ?? header;
      rows.forEach(({ rowNumber, cells }) => {
        const record = toRecord(header, cells, fieldTypes);
        header.forEach((fieldName, i) => {
          if (record[fieldName] === undefined) {
            report(file, rowNumber, `${fieldName} must be true or false, not "${cells[i].slice(0, 50)}"`);
          }
        });
        if (!record.Id) {
          report(file, rowNumber, 'the Id column is empty. Give the row any unique text.');
          return;
        }
        if (seenIds.has(record.Id)) {
          report(file, rowNumber, `the Id ${record.Id} is used by an earlier row`);
          return;
        }
        seenIds.add(record.Id);
        if (++totalRows > maxRecords) {
          throw new MigrationLimitError(
            `This migration is limited to ${maxRecords.toLocaleString()} records and the package has more. Remove rows from the package and load it again.`,
          );
        }
      });
    }
  }
  if (problemCount) {
    throw new Error(
      `The package has ${problemCount.toLocaleString()} ${problemCount === 1 ? 'problem' : 'problems'} to fix before it can be loaded:\n${problems.join('\n')}${problemCount > problems.length ? '\n…' : ''}`,
    );
  }

  const references = await readReferences(reader, manifest, seenIds);

  const stats: Record<string, ObjectStats> = {};
  /** Jetstream writes Ids with 18 characters, so any other one was typed */
  const typedIds = new Set<string>();
  /** Lookup value -> "Sobject.Field" -> count, for values that are not rows of the package */
  const lookupValues = new Map<string, Record<string, number>>();
  for (const [sobject, { files }] of Object.entries(manifest.objects)) {
    const describe = sourceDescribes[sobject];
    const fieldTypes = getFieldTypes(describe);
    const nameField = describe?.fields.find((field) => field.nameField)?.name;
    stats[sobject] = { staged: 0, fields: {} };
    let chunk = 0;
    let buffer: SfRecord[] = [];
    const flush = async () => {
      if (!buffer.length) {
        return;
      }
      const records = buffer;
      buffer = [];
      await staging.writeChunk('source', sobject, chunk, records);
      await ledger.putRecords(
        records.map((record, row): LedgerRecord => ({
          sourceId: record.Id,
          sobject,
          chunk,
          row,
          name: (nameField && record[nameField] ? String(record[nameField]) : '') || record.Id,
          state: 'pending',
          action: 'none',
          targetId: null,
          attempts: 0,
          ...(typedIds.has(record.Id) ? { hasTypedId: true } : {}),
        })),
      );
      chunk++;
    };
    for (const file of files) {
      const { header, rows } = await readRecordFile(reader, file);
      const idColumn = header.indexOf('Id');
      const statFields = header
        .filter((fieldName) => fieldName !== 'Id')
        .map((source) => ({ source, type: fieldTypes.get(source) ?? 'string' }));
      for (const { cells } of rows) {
        const record = toRecord(header, cells, fieldTypes);
        header.forEach((fieldName) => {
          const value = record[fieldName];
          if (fieldName !== 'Id' && fieldTypes.get(fieldName) === 'reference' && typeof value === 'string' && value) {
            const usedBy = lookupValues.get(value) ?? {};
            usedBy[`${sobject}.${fieldName}`] = (usedBy[`${sobject}.${fieldName}`] ?? 0) + 1;
            lookupValues.set(value, usedBy);
          }
        });
        if (!hasValidIdSuffix(cells[idColumn])) {
          typedIds.add(record.Id);
        }
        buffer.push(record);
        addFieldStats(stats[sobject], statFields, record);
        stats[sobject].staged++;
        if (buffer.length >= STAGING_CHUNK_RECORDS) {
          await flush();
          onProgress?.(sobject, stats[sobject].staged);
        }
      }
    }
    await flush();
    onProgress?.(sobject, stats[sobject].staged);
  }

  // Lookup values that are neither rows of the package nor listed references (rows edited by hand) still get a row
  lookupValues.forEach((usedBy, value) => {
    if (seenIds.has(value)) {
      return;
    }
    const existing = references.get(value);
    references.set(value, {
      ...(existing ?? {
        sourceId: value,
        sobject: manifest.keyPrefixes[getKeyPrefix(value)] ?? 'Unknown',
        identity: {},
        targetId: null,
        method: 'none',
        state: 'unresolved',
      }),
      usedBy,
    } as LedgerReference);
  });
  const referenceRows = Array.from(references.values()).filter(({ usedBy }) => Object.keys(usedBy).length);
  for (let i = 0; i < referenceRows.length; i += 5000) {
    await ledger.putReferences(referenceRows.slice(i, i + 5000));
  }

  const run = await ledger.getRun();
  // Not ready yet: the caller still has to look for records of earlier migrations and resolve the references
  await ledger.patchRun({ stats, phase: 'extracting', extract: { ...run.extract, readFields, masked: getStoredMasks(plan), done: true } });
}
