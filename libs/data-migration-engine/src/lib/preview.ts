import type { DescribeSObjectResult } from '@jetstream/types';
import { CHANGED_MEANWHILE_CODE, getFieldTypeLookup, usesBulkApi } from './batches';
import type { EngineContext } from './context';
import { adjustPayload } from './handlers';
import { applyMatchPlanChanges } from './load';
import { fetchCurrentValues } from './match';
import { isRequired } from './plan';
import type { PreparedRow, RowPatch } from './prepare';
import { collectTargetClaims, forEachStagedGroup, PREPARE_GROUP_SIZE, prepareRows, UNSETTLED_STATES } from './prepare';
import { getObjectSettings } from './recipe';
import { to15 } from './soql';
import type { Binding, PredictedBindings } from './transform';
import {
  bindLookups,
  collectLookupValues,
  getAssumedId,
  isAssumedId,
  isLookupNotCopiedNote,
  isOwnerReplacedNote,
  readStagedRecords,
  transformRecord,
  valuesEqual,
} from './transform';
import type { LedgerRecord, MigrationRecipe, ObjectPlan, RecordState, SfRecord } from './types';

const MAX_SAMPLES_PER_ACTION = 100;
const MAX_VALUE_CHARS = 250;
/** Records that were not written are tried again by the next run, so they are part of what it will do */
const PREVIEWED_STATES: RecordState[] = [...UNSETTLED_STATES, 'failed', 'blocked'];
const DONE_STATES: RecordState[] = ['created', 'updated', 'unchanged', 'linked'];

export type PreviewAction = 'insert' | 'update' | 'unchanged' | 'link' | 'skip' | 'blocked' | 'needsDecision';

export interface PreviewSample {
  sourceId: string;
  name: string;
  targetId: string | null;
  matchedBy?: string;
  /** Why the record is skipped, blocked or waiting */
  reason?: string;
  /** Lookups that will be left empty and owners that will be replaced */
  notes: string[];
  /** The values an update changes, or the ones a new record gets */
  changes: { field: string; from: string | null; to: string | null }[];
}

export type LoadPreview = Record<PreviewAction, number> & {
  sobject: string;
  /** Written by an earlier start of the same run, with nothing left to change */
  done: number;
  /** Required fields new records will be without: target field -> number of records */
  insertBlanks?: Record<string, number>;
  /** Records written a second time, once the records their lookups point at exist */
  lookupUpdates?: number;
  ownersReplaced: number;
  lookupsEmpty: number;
  samples: Record<PreviewAction, PreviewSample[]>;
};

function createPreview(sobject: string): LoadPreview {
  return {
    sobject,
    insert: 0,
    update: 0,
    unchanged: 0,
    link: 0,
    skip: 0,
    blocked: 0,
    needsDecision: 0,
    done: 0,
    ownersReplaced: 0,
    lookupsEmpty: 0,
    samples: { insert: [], update: [], unchanged: [], link: [], skip: [], blocked: [], needsDecision: [] },
  };
}

const ACTIONS_BY_STATE: Partial<Record<RecordState, PreviewAction>> = {
  needsDecision: 'needsDecision',
  unchanged: 'unchanged',
  updated: 'unchanged',
  linked: 'link',
  blocked: 'blocked',
  // Such as a chosen target record that is gone: nothing is written, and not because anybody wanted it skipped
  failed: 'blocked',
};

function getAction(item: PreparedRow): PreviewAction {
  return item.kind === 'settle' ? (ACTIONS_BY_STATE[item.patch.state as RecordState] ?? 'skip') : item.kind;
}

/** What records that point at this one can count on */
function predictBinding({ row, patch }: PreparedRow, action: PreviewAction): Binding {
  switch (action) {
    case 'insert':
      return { kind: 'assumed', id: getAssumedId(row.sourceId) };
    case 'update':
    case 'unchanged':
    case 'link':
      return { kind: 'target', id: patch.targetId as string };
    case 'needsDecision':
      return { kind: 'wait', state: 'needsDecision' };
    default:
      return { kind: 'dead', state: patch.state ?? 'skipped' };
  }
}

function toText(value: unknown): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const text = isAssumedId(value) ? 'The migrated record' : String(value);
  return text.length > MAX_VALUE_CHARS ? `${text.slice(0, MAX_VALUE_CHARS)}…` : text;
}

function toSample(item: PreparedRow): PreviewSample {
  const { row, patch } = item;
  return {
    sourceId: row.sourceId,
    name: row.name,
    targetId: patch.targetId ?? null,
    matchedBy: patch.matchedBy,
    reason: patch.error?.message ?? (patch.state === 'skipped' ? 'Skipped by you' : undefined),
    notes: patch.droppedLookups ?? [],
    changes:
      item.kind === 'settle'
        ? []
        : Object.entries(item.payload)
            .filter(([field]) => field !== 'Id')
            .map(([field, value]) => ({ field, from: toText(item.before?.[field]), to: toText(value) })),
  };
}

/** An existing record with lookups that are only filled in once the records they point at have been written */
interface WaitingRecord {
  row: LedgerRecord;
  targetId: string;
  /** The values of those lookups in the source */
  record: SfRecord;
  pendingPatch: string[];
  /** Where the record was counted. The ones that turn out to change are updates. */
  countedAs: 'unchanged' | 'done' | 'update';
}

const pickLookups = (record: SfRecord, fieldNames: string[]): SfRecord =>
  Object.fromEntries(fieldNames.map((fieldName) => [fieldName, record[fieldName]]));

/** Existing records an earlier start of the run left with lookups to fill in, which the next one does */
async function collectWaitingFromEarlier(context: EngineContext, sobject: string): Promise<WaitingRecord[]> {
  const waiting: WaitingRecord[] = [];
  await context.ledger.iterateRecords({ sobject, states: ['unchanged', 'updated'], hasPendingPatch: true }, async (page) => {
    const rows = page.filter(({ targetId, patchError }) => targetId && patchError?.code !== CHANGED_MEANWHILE_CODE);
    const staged = await readStagedRecords(context, sobject, rows);
    rows.forEach((row) => {
      const record = staged.get(row.sourceId);
      const pendingPatch = row.pendingPatch ?? [];
      if (record) {
        const countedAs = 'done';
        waiting.push({ row, targetId: row.targetId as string, record: pickLookups(record, pendingPatch), pendingPatch, countedAs });
      }
    });
  });
  return waiting;
}

/**
 * Lookups to records that do not exist yet are written by a later update, also on records that existed before and need
 * no other change. Those are updates of existing records like any other, so they are counted and shown as such. Runs
 * after every object was looked at, when it is known what each lookup will point at.
 */
async function previewLookupUpdates(
  context: EngineContext,
  objectPlan: ObjectPlan,
  preview: LoadPreview,
  waiting: WaitingRecord[],
  predicted: PredictedBindings,
) {
  const { sobject } = objectPlan;
  const getType = getFieldTypeLookup(context, sobject);
  for (let i = 0; i < waiting.length; i += PREPARE_GROUP_SIZE) {
    const group = waiting.slice(i, i + PREPARE_GROUP_SIZE);
    const bindings = await bindLookups(
      context,
      collectLookupValues(
        objectPlan,
        group.map(({ record }) => record),
      ),
      predicted,
    );
    bindings.forEach((binding, sourceId) => {
      if (binding.kind === 'assumed') {
        bindings.set(sourceId, { kind: 'target', id: binding.id });
      }
    });
    const payloads = group.map(({ record, pendingPatch }) => transformRecord(context, objectPlan, record, bindings, pendingPatch).payload);
    const fields = Array.from(new Set(payloads.flatMap((payload) => Object.keys(payload))));
    if (!fields.length) {
      continue;
    }
    const current = await fetchCurrentValues(
      context,
      sobject,
      group.map(({ targetId }) => targetId),
      fields,
    );
    group.forEach(({ row, targetId, countedAs }, index) => {
      const now = current.get(to15(targetId));
      const changes = Object.entries(payloads[index])
        .filter(([field, value]) => now && value !== null && !valuesEqual(value, now[field], getType(field)))
        .map(([field, value]) => ({ field, from: toText(now?.[field]), to: toText(value) }));
      if (!changes.length) {
        return;
      }
      preview.lookupUpdates = (preview.lookupUpdates ?? 0) + 1;
      const updateSample = preview.samples.update.find(({ sourceId }) => sourceId === row.sourceId);
      if (countedAs === 'update') {
        updateSample?.changes.push(...changes);
        return;
      }
      preview[countedAs]--;
      preview.update++;
      const counted = preview.samples.unchanged.find(({ sourceId }) => sourceId === row.sourceId);
      preview.samples.unchanged = preview.samples.unchanged.filter((sample) => sample !== counted);
      if (preview.samples.update.length < MAX_SAMPLES_PER_ACTION) {
        const sample = counted ?? { sourceId: row.sourceId, name: row.name, targetId, matchedBy: row.matchedBy, notes: [] };
        preview.samples.update.push({ ...sample, changes });
      }
    });
  }
}

function countInsertBlanks(preview: LoadPreview, record: SfRecord, payload: SfRecord, describe: DescribeSObjectResult | undefined) {
  const insertBlanks = (preview.insertBlanks ??= {});
  // Some records must not have a value for a required field, such as the name of a person account
  const isAccepted = (fieldName: string) => fieldName in adjustPayload(preview.sobject, record, { [fieldName]: '' });
  describe?.fields.filter(isRequired).forEach(({ name }) => {
    const isBlank = payload[name] === undefined || payload[name] === null || payload[name] === '';
    if (isBlank && isAccepted(name)) {
      insertBlanks[name] = (insertBlanks[name] ?? 0) + 1;
    }
  });
}

/**
 * Works out what a run would do without writing anything to the target. Every record of the run is in exactly one of
 * the counts. Records that need a decision are marked in the ledger so the user can decide before starting.
 */
export async function previewLoad(context: EngineContext): Promise<LoadPreview[]> {
  const { ledger, plan } = context;
  const output: LoadPreview[] = [];
  const predicted: PredictedBindings = new Map();
  const waitingByObject = new Map<string, WaitingRecord[]>();
  await applyMatchPlanChanges(context);
  await ledger.iterateRecords({ states: ['unknown'] }, async (rows) => {
    // Nobody has said what became of these, so records that need them wait
    rows.forEach(({ sourceId }) => predicted.set(sourceId, { kind: 'wait', state: 'unknown' }));
  });
  for (const sobject of plan.order) {
    const objectPlan = plan.objects[sobject];
    const preview = createPreview(sobject);
    output.push(preview);
    preview.done = await ledger.countRecords({ sobject, states: DONE_STATES });
    // Settled already, by the user or by an earlier start
    await ledger.iterateRecords({ sobject, states: ['skipped', 'unknown'] }, async (rows) => {
      rows.forEach((row) => {
        const action = row.state === 'unknown' ? 'needsDecision' : 'skip';
        preview[action]++;
        if (preview.samples[action].length < MAX_SAMPLES_PER_ACTION) {
          preview.samples[action].push(toSample({ kind: 'settle', row, patch: { state: row.state, error: row.error } }));
        }
      });
    });
    const waiting = await collectWaitingFromEarlier(context, sobject);
    waitingByObject.set(sobject, waiting);
    const total = await ledger.countRecords({ sobject, states: PREVIEWED_STATES });
    if (!total) {
      continue;
    }
    const claims = await collectTargetClaims(context, objectPlan, PREVIEWED_STATES, predicted);
    let done = 0;
    await forEachStagedGroup(context, sobject, PREVIEWED_STATES, async (rows, staged) => {
      const prepared = await prepareRows(context, objectPlan, rows, staged, claims, predicted);
      const changes: { sourceId: string; patch: RowPatch }[] = [];
      // Lookups to records that are written before this group are part of the insert itself
      const isWrittenLater = (record: SfRecord, fieldName: string) => !predicted.has(record[fieldName]);
      const deferredInserts = prepared.filter(
        ({ kind, row, patch }) =>
          kind === 'insert' && patch.pendingPatch?.some((fieldName) => isWrittenLater(staged.get(row.sourceId) ?? {}, fieldName)),
      ).length;
      preview.lookupUpdates = (preview.lookupUpdates ?? 0) + deferredInserts;
      prepared.forEach((item) => {
        const action = getAction(item);
        const { pendingPatch = [], targetId, droppedLookups: notes = [] } = item.patch;
        const record = staged.get(item.row.sourceId);
        if (item.kind === 'insert' && record) {
          countInsertBlanks(preview, record, item.payload, context.targetDescribes[sobject]);
        }
        if (pendingPatch.length && targetId && record && (action === 'unchanged' || action === 'update')) {
          waiting.push({ row: item.row, targetId, record: pickLookups(record, pendingPatch), pendingPatch, countedAs: action });
        }
        predicted.set(item.row.sourceId, predictBinding(item, action));
        preview[action]++;
        if (action === 'insert' || action === 'update') {
          preview.ownersReplaced += notes.some(isOwnerReplacedNote) ? 1 : 0;
          preview.lookupsEmpty += notes.some(isLookupNotCopiedNote) ? 1 : 0;
        }
        if (preview.samples[action].length < MAX_SAMPLES_PER_ACTION) {
          preview.samples[action].push(toSample(item));
        }
        if (action === 'needsDecision') {
          changes.push({ sourceId: item.row.sourceId, patch: item.patch });
        } else if (item.row.state === 'needsDecision') {
          // The settings changed since the last preview and this record no longer needs a decision
          changes.push({
            sourceId: item.row.sourceId,
            patch: { state: 'pending', candidateTargetIds: undefined, matchedBy: undefined, error: undefined },
          });
        }
      });
      await ledger.updateRecords(changes);
      done += rows.length;
      context.progress({ step: 'preview', sobject, done, total });
    });
  }
  for (const preview of output) {
    await previewLookupUpdates(context, plan.objects[preview.sobject], preview, waitingByObject.get(preview.sobject) ?? [], predicted);
  }
  return output;
}

/**
 * Roughly how many API requests a run takes: the writes, the later updates of lookups, and the reads that go with them (finding matches, and the
 * values before and after an update). Uses the same rule as the load to choose between Collections and Bulk.
 */
export function estimateApiCalls(recipe: MigrationRecipe, preview: LoadPreview[], hasBulk = true): number {
  const { options } = recipe;
  return preview.reduce((sum, { sobject, insert, update, unchanged, link, needsDecision, lookupUpdates = 0 }) => {
    const total = insert + update + unchanged + link + needsDecision;
    const useBulk = hasBulk && usesBulkApi(options, total);
    const batchSize = useBulk ? options.bulkBatchSize : options.batchSize;
    // A Bulk API batch is submitted, polled a few times and its results are read
    const callsPerBatch = useBulk ? 6 : 1;
    const writes = (Math.ceil(insert / batchSize) + Math.ceil(update / batchSize)) * callsPerBatch;
    const matchReads = getObjectSettings(recipe, sobject).writeMode !== 'create' ? Math.ceil(total / 200) * 2 : 0;
    const imageReads = Math.ceil((update + unchanged) / 200) + Math.ceil(update / 200);
    // Always sent through Collections. Records that existed before are read around it as well.
    const lookupWrites = Math.ceil(lookupUpdates / options.batchSize) * (update ? 3 : 1);
    return sum + writes + matchReads + imageReads + lookupWrites;
  }, 0);
}
