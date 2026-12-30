import { getFieldTypeLookup } from './batches';
import type { EngineContext } from './context';
import { checkpoint } from './context';
import { adjustPayload } from './handlers';
import { getSettingsKey } from './load';
import { fetchCurrentValues } from './match';
import { isFixedParent } from './prepare';
import { to15 } from './soql';
import { bindLookups, collectLookupValues, forEachPageByChunk, readStagedRecords, transformRecord, valuesEqual } from './transform';
import type { FieldPlan, LedgerRecord, RecordState, SfRecord } from './types';

export interface VerifyMismatch {
  sobject: string;
  sourceId: string;
  targetId: string | null;
  field: string;
  expected: unknown;
  actual: unknown;
}

export interface VerifyMissingRecord {
  sobject: string;
  sourceId: string;
  targetId: string;
  name: string;
}

export interface VerifyResult {
  checked: number;
  /** Records that were written. More than `checked` when only a sample was read back. */
  total: number;
  missing: number;
  /** The records behind `missing`, capped like `mismatches` */
  missingRecords: VerifyMissingRecord[];
  /** Every difference that was found, also the ones past what `mismatches` keeps */
  mismatchCount: number;
  mismatches: VerifyMismatch[];
  /** How many of the differences are a parent that cannot be changed on a record that existed before */
  parentsKept: number;
}

const MAX_ROWS_KEPT = 5000;
const WRITTEN_STATES: RecordState[] = ['created', 'updated', 'unchanged'];

type WrittenRecord = LedgerRecord & { targetId: string };

/**
 * The context as it was when a record was written. Settings can change between two starts of a run, and comparing
 * earlier records with the later settings would report every one of them.
 */
async function createContextLookup(context: EngineContext) {
  const { writtenRecipes = [], extract } = await context.ledger.getRun();
  const currentKey = getSettingsKey(context.recipe);
  const contexts = writtenRecipes.map((recipe) =>
    getSettingsKey(recipe) === currentKey ? context : { ...context, recipe, plan: context.compile(recipe, extract.readFields) },
  );
  return (index: number | undefined) => (index === undefined ? context : (contexts[index] ?? context));
}

function groupBy<Item, Key>(items: Item[], getKey: (item: Item) => Key): Map<Key, Item[]> {
  const groups = new Map<Key, Item[]>();
  items.forEach((item) => groups.set(getKey(item), [...(groups.get(getKey(item)) ?? []), item]));
  return groups;
}

/** What each record was meant to get, by the settings it was written with and those its later lookups were filled in with */
async function getExpectedValues(
  context: EngineContext,
  getContext: (index: number | undefined) => EngineContext,
  sobject: string,
  rows: WrittenRecord[],
): Promise<Map<string, SfRecord>> {
  const staged = await readStagedRecords(context, sobject, rows);
  const expected = new Map<string, SfRecord>();
  for (const [index, group] of groupBy(rows, ({ writtenWith }) => writtenWith)) {
    const writtenContext = getContext(index);
    const objectPlan = writtenContext.plan.objects[sobject];
    if (!objectPlan) {
      continue;
    }
    const records = group.map(({ sourceId }) => staged.get(sourceId)).filter((record): record is SfRecord => !!record);
    const bindings = await bindLookups(writtenContext, collectLookupValues(objectPlan, records));
    const planned = [...objectPlan.fields, ...objectPlan.constants];
    group.forEach(({ sourceId, state, patchedWith = {} }) => {
      const record = staged.get(sourceId);
      if (!record) {
        return;
      }
      const { payload: values } = transformRecord(writtenContext, objectPlan, record, bindings, { isExisting: state !== 'created' });
      const payload = adjustPayload(sobject, record, values);
      // Values that could not be part of the write are not expected to be there. A parent that cannot be changed is still
      // compared: under another one the record is not what the source has.
      const comparedParents = new Set(objectPlan.fields.filter((field) => isFixedParent(field) && payload[field.target]));
      planned
        .filter(({ createable, updateable }) => (state === 'created' ? !createable : !updateable))
        .filter((field) => state === 'created' || !comparedParents.has(field as FieldPlan))
        .forEach(({ target }) => delete payload[target]);
      objectPlan.fields.filter(({ source }) => source in patchedWith).forEach(({ target }) => delete payload[target]);
      expected.set(sourceId, payload);
    });
  }
  const patches = rows.flatMap((row) => Object.entries(row.patchedWith ?? {}).map(([fieldName, index]) => ({ row, fieldName, index })));
  for (const [index, group] of groupBy(patches, (patch) => patch.index)) {
    const patchContext = getContext(index);
    const objectPlan = patchContext.plan.objects[sobject];
    if (!objectPlan) {
      continue;
    }
    const records = group.map(({ row }) => staged.get(row.sourceId)).filter((record): record is SfRecord => !!record);
    const bindings = await bindLookups(patchContext, collectLookupValues(objectPlan, records));
    group.forEach(({ row, fieldName }) => {
      const record = staged.get(row.sourceId);
      if (record) {
        const { payload } = transformRecord(patchContext, objectPlan, record, bindings, {
          onlyFields: [fieldName],
          isExisting: row.state !== 'created',
        });
        expected.set(row.sourceId, { ...expected.get(row.sourceId), ...payload });
      }
    });
  }
  return expected;
}

/**
 * Reads back what a run wrote and compares it with what it meant to write: every record exists, every copied value
 * arrived, and every lookup points at the migrated copy of what the source pointed at. Differences are usually
 * automation in the target (triggers, flows, defaults) changing values after the save.
 */
export async function runVerify(context: EngineContext, sampleEvery = 1): Promise<VerifyResult> {
  const { ledger, plan } = context;
  const result: VerifyResult = { checked: 0, total: 0, missing: 0, missingRecords: [], mismatchCount: 0, mismatches: [], parentsKept: 0 };
  const getContext = await createContextLookup(context);
  const { writeOrder = [] } = await ledger.getRun();
  for (const sobject of new Set([...writeOrder, ...plan.order])) {
    const getType = getFieldTypeLookup(context, sobject);
    const fixedParents = new Set((plan.objects[sobject]?.fields ?? []).filter(isFixedParent).map(({ target }) => target));
    let pageNumber = 0;
    result.total += await ledger.countRecords({ sobject, states: WRITTEN_STATES });
    await forEachPageByChunk(
      context,
      { sobject, states: WRITTEN_STATES },
      async (page) => {
        checkpoint(context);
        if (pageNumber++ % sampleEvery !== 0) {
          return;
        }
        const rows = page.filter((row): row is WrittenRecord => !!row.targetId);
        const expected = await getExpectedValues(context, getContext, sobject, rows);
        const actual = await fetchCurrentValues(
          context,
          sobject,
          rows.map(({ targetId }) => targetId),
          Array.from(new Set(Array.from(expected.values()).flatMap((payload) => Object.keys(payload)))),
        );
        rows.forEach(({ sourceId, targetId, name, state }) => {
          const target = actual.get(to15(targetId));
          result.checked++;
          if (!target) {
            result.missing++;
            if (result.missingRecords.length < MAX_ROWS_KEPT) {
              result.missingRecords.push({ sobject, sourceId, targetId, name });
            }
            return;
          }
          Object.entries(expected.get(sourceId) ?? {}).forEach(([field, value]) => {
            // An empty value is only written by an update; a new record may have been given a default
            if ((value === null && state === 'created') || valuesEqual(value, target[field], getType(field))) {
              return;
            }
            result.mismatchCount++;
            result.parentsKept += state !== 'created' && fixedParents.has(field) ? 1 : 0;
            if (result.mismatches.length < MAX_ROWS_KEPT) {
              result.mismatches.push({ sobject, sourceId, targetId, field, expected: value, actual: target[field] });
            }
          });
        });
        context.progress({ step: 'verify', sobject, done: result.checked });
      },
      200,
    );
  }
  return result;
}
