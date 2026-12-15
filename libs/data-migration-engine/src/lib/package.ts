import type { DescribeSObjectResult, Field } from '@jetstream/types';
import { coerceCsvValue } from './adapters/rest-org-client';
import type { EngineContext } from './context';
import { neutralizeFormula, parseCsv, restoreFormula, toCsv } from './csv';
import { addFieldStats, MigrationLimitError } from './extract';
import type { DescribeMap } from './plan';
import { getKeyPrefix, looksLikeId } from './soql';
import type { Ledger, LedgerRecord, LedgerReference, MigrationRecipe, ObjectStats, SfRecord, StagingStore } from './types';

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
];

export interface PackageManifest {
  format: typeof PACKAGE_FORMAT;
  version: 1;
  createdAt: string;
  source: { orgId: string; label: string } | null;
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

type PackageField = Pick<
  Field,
  | 'name'
  | 'label'
  | 'type'
  | 'referenceTo'
  | 'createable'
  | 'updateable'
  | 'nillable'
  | 'nameField'
  | 'filterable'
  | 'externalId'
  | 'length'
>;

function slimDescribe(describe: DescribeSObjectResult) {
  return {
    name: describe.name,
    label: describe.label,
    keyPrefix: describe.keyPrefix,
    queryable: describe.queryable,
    createable: describe.createable,
    updateable: describe.updateable,
    childRelationships: [],
    recordTypeInfos: describe.recordTypeInfos ?? [],
    fields: describe.fields.map(
      ({ name, label, type, referenceTo, createable, updateable, nillable, nameField, filterable, externalId, length }): PackageField => ({
        name,
        label,
        type,
        referenceTo,
        createable,
        updateable,
        nillable,
        nameField,
        filterable,
        externalId,
        length,
      }),
    ),
  };
}

const README = `Jetstream data migration package
================================

Each object has one or more CSV files. The Id column holds the record's Id in the org the data came from; it is only
used to tie records together and is never written to the target org.

You can edit this package before loading it:
- Change any value.
- Delete rows you do not want.
- Add rows. Give each new row any unique text in the Id column, and use that same text in the lookup columns of
  other rows that should point at it.
- In _references.csv, type a record Id from the target org in the TargetId column to choose what a reference
  points at. Leave it empty to let Jetstream find the record.

Cells that start with =, +, - or @ carry a leading apostrophe so spreadsheet programs do not run them as formulas.
It is removed again when the package is loaded.

Load the package from Jetstream: Data Migration > New migration > From a package.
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
    source: sourceInfo ? { orgId: sourceInfo.orgId, label: sourceInfo.label } : null,
    recipe,
    keyPrefixes: plan.keyPrefixes,
    objects: {},
    references: 0,
  };

  for (const sobject of plan.order) {
    const fields = plan.objects[sobject].queryFields;
    const entry: PackageManifest['objects'][string] = { files: [], count: 0, fields };
    manifest.objects[sobject] = entry;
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
      records.forEach((record, i) => {
        if (staged[i]?.chunk === chunk) {
          rows.push(fields.map((fieldName) => neutralizeFormula(record[fieldName])));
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
  await ledger.iterateReferences({}, async (references) => {
    references.forEach(({ sourceId, sobject, targetId, method, state, identity, usedBy }) => {
      referenceRows.push([
        sourceId,
        sobject,
        method === 'override' ? targetId : '',
        state,
        ...REFERENCE_IDENTITY_COLUMNS.map((column) => neutralizeFormula(identity[column])),
        Object.entries(usedBy)
          .map(([field, count]) => `${field} (${count})`)
          .join('; '),
      ]);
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
  return {
    sobject: row.sobject,
    sourceId: row.sourceId,
    name: row.name ?? '',
    state: row.state,
    targetId: row.targetId ?? '',
    matchedBy: row.matchedBy ?? '',
    errorCode: row.error?.code ?? '',
    errorMessage: row.error?.message ?? '',
    notes: [...(row.droppedLookups ?? []), ...(row.patchError ? [`Lookup update failed: ${row.patchError.message}`] : [])].join('; '),
  };
}

/** One row per record with what happened to it. Written in parts so a large run never builds one huge string. */
export async function exportResults(
  context: Pick<EngineContext, 'ledger'>,
  writer: PackageWriter,
  baseName = RESULTS_FILE,
): Promise<number> {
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
  await context.ledger.iterateRecords({}, async (page) => {
    page.forEach((row) => {
      const { sobject, sourceId, name, state, targetId, matchedBy, errorCode, errorMessage, notes } = toResultRow(row);
      rows.push([sobject, sourceId, neutralizeFormula(name), state, targetId, matchedBy, errorCode, errorMessage, notes]);
    });
    total += page.length;
    if (rows.length >= ROWS_PER_FILE) {
      await flush();
    }
  });
  await flush();
  return total;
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

/**
 * Package -> staging. Takes the place of reading from a source org: the rows become staged records with ledger
 * rows, and the references are stored with what identifies them so they can be found in whichever org is the target.
 */
export async function stagePackage(
  {
    ledger,
    staging,
    sourceDescribes,
    recipe,
  }: { ledger: Ledger; staging: StagingStore; sourceDescribes: DescribeMap; recipe: MigrationRecipe },
  reader: PackageReader,
  manifest: PackageManifest,
  onProgress?: (sobject: string, done: number) => void,
): Promise<void> {
  const stats: Record<string, ObjectStats> = {};
  const { maxRecords } = recipe.options;
  let totalStaged = 0;
  const seenIds = new Set<string>();
  /** Lookup value -> "Sobject.Field" -> count, for values that are not rows of the package */
  const lookupValues = new Map<string, Record<string, number>>();

  for (const [sobject, { files }] of Object.entries(manifest.objects)) {
    const describe = sourceDescribes[sobject];
    const fieldTypes = new Map(describe?.fields.map(({ name, type }) => [name, type]) ?? []);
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
        })),
      );
      chunk++;
    };
    let statFields: { source: string; type: string }[] = [];
    for (const file of files) {
      const text = await reader.readText(file);
      if (text === null) {
        throw new Error(`The package is incomplete: ${file} is missing`);
      }
      const rows = parseCsv(text);
      const header = rows.shift() ?? [];
      if (!header.includes('Id')) {
        throw new Error(`${file} has no Id column`);
      }
      statFields = header.filter((fieldName) => fieldName !== 'Id').map((source) => ({ source, type: fieldTypes.get(source) ?? 'string' }));
      for (const row of rows) {
        const record: SfRecord = {};
        header.forEach((fieldName, i) => {
          record[fieldName] = coerceCsvValue(restoreFormula(row[i] ?? ''), fieldTypes.get(fieldName));
        });
        if (!record.Id || seenIds.has(record.Id)) {
          continue;
        }
        seenIds.add(record.Id);
        if (++totalStaged > maxRecords) {
          throw new MigrationLimitError(
            `This migration is limited to ${maxRecords.toLocaleString()} records and the package has more. Remove rows from the package and try again.`,
          );
        }
        header.forEach((fieldName) => {
          const value = record[fieldName];
          if (fieldName !== 'Id' && fieldTypes.get(fieldName) === 'reference' && typeof value === 'string' && value) {
            const usedBy = lookupValues.get(value) ?? {};
            usedBy[`${sobject}.${fieldName}`] = (usedBy[`${sobject}.${fieldName}`] ?? 0) + 1;
            lookupValues.set(value, usedBy);
          }
        });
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

  const references = new Map<string, LedgerReference>();
  const referencesText = await reader.readText(REFERENCES_FILE);
  if (referencesText) {
    const rows = parseCsv(referencesText);
    const header = rows.shift() ?? [];
    const column = (name: string) => header.indexOf(name);
    rows.forEach((row) => {
      const sourceId = row[column('SourceId')];
      if (!sourceId || seenIds.has(sourceId)) {
        return;
      }
      const identity: Record<string, unknown> = {};
      REFERENCE_IDENTITY_COLUMNS.forEach((name) => {
        const value = restoreFormula(row[column(name)] ?? '');
        if (value !== '') {
          identity[name] = name === 'IsStandard' ? value.trim().toLowerCase() === 'true' : value;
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
  await ledger.patchRun({ stats, phase: 'extracted', extract: { ...run.extract, done: true } });
}
