import type { DescribeSObjectResult } from '@jetstream/types';
import { type EngineContext, getDescribe } from './context';
import { fetchCurrentValues } from './match';
import { getPossibleMatches } from './own-decisions';
import { getKeyPrefix, to15 } from './soql';
import { hasLostInsert } from './stored-fields';
import { readStagedRecords } from './transform';
import type { LedgerRecord, SfRecord } from './types';
import { readImages } from './undo-images';
import { canSeeEveryRecord } from './visibility';

export interface UndoHold {
  /** Target Ids (15 characters) of the inserted records that have to stay */
  heldIds: ReadonlySet<string>;
  /**
   * Holds back every inserted record these records point at, and what those point at in turn. Of
   * a lost insert it is not known which record it became, so all records that may be the one count.
   */
  keep(sobject: string, rows: LedgerRecord[]): Promise<void>;
  /** Of lost inserts, whatever became of the row since: holds back what the record may point at that cannot be seen */
  keepLost(sobject: string, rows: LedgerRecord[]): Promise<void>;
  /** Holds back every inserted record that records of these objects could point at, for when nothing more is known */
  keepAllReferenced(sobjects: Iterable<string>): Promise<void>;
  /** Whether records of this object can point at an inserted one */
  canReference(sobject: string): Promise<boolean>;
  /** Holds back these inserted records themselves, and what they point at */
  hold(sobject: string, rows: LedgerRecord[]): Promise<void>;
  /** The same for records of which only the target Id is known */
  holdTargets(sobject: string, targetIds: Iterable<string>): Promise<void>;
  /** The same when it is not known either whether they are inserted records */
  holdIds(targetIds: Iterable<string>): Promise<void>;
}

/** Also when the user said which record a lost insert became */
const isInsertedByRun = ({ action, decision, decisionIsOutcome }: LedgerRecord) =>
  action === 'insert' || (!!decisionIsOutcome && decision?.kind === 'link');

/**
 * Works out which inserted records undo cannot delete without damaging a record that stays. The lookups are read from
 * the target and not from what was written, so a record is free again once nothing that stays points at it. Only for a
 * record or a lookup that can no longer be seen, what was written is all there is to go by.
 *
 * The rule: an inserted record is only deleted when no record this device knows of could still point at it unseen.
 */
export function createUndoHold(context: EngineContext, order: string[]): UndoHold {
  const { ledger } = context;
  const heldIds = new Set<string>();
  const checkedIds = new Set<string>();
  /** Key prefix -> object, for the objects that have inserted records. Only once something is kept. */
  let insertedObjects: Promise<Map<string, string>> | undefined;

  async function describe(sobject: string): Promise<DescribeSObjectResult> {
    const result = await getDescribe(context, 'target', sobject);
    if (!result) {
      // Going on would delete records without knowing what points at them
      throw new Error(`${sobject} could not be read in the target org, so it is not known which records are safe to delete.`);
    }
    return result;
  }

  async function findInsertedObjects() {
    const output = new Map<string, string>();
    for (const sobject of order) {
      if (await ledger.countRecords({ sobject, states: ['created', 'undoFailed'] })) {
        const { keyPrefix } = await describe(sobject);
        if (keyPrefix) {
          output.set(keyPrefix, sobject);
        }
      }
    }
    return output;
  }

  /** The lookups of an object that can point at an inserted record, with the objects that have those */
  async function getLookups(sobject: string): Promise<{ name: string; inserted: string[] }[]> {
    insertedObjects ??= findInsertedObjects();
    const inserted = new Set((await insertedObjects).values());
    if (!inserted.size) {
      return [];
    }
    return (await describe(sobject)).fields.flatMap(({ name, type, referenceTo }) => {
      const found = type === 'reference' ? (referenceTo ?? []).filter((referenced) => inserted.has(referenced)) : [];
      return found.length ? [{ name, inserted: found }] : [];
    });
  }

  /** What was inserted is not kept, but the lookups of the source records say which inserted records it points at */
  async function readInsertedLookups(sobject: string, rows: LedgerRecord[], isWanted: (fieldName: string) => boolean): Promise<string[]> {
    const lookups = (context.sourceDescribes[sobject]?.fields ?? []).filter(({ name, type }) => type === 'reference' && isWanted(name));
    if (!rows.length || !lookups.length) {
      return [];
    }
    const staged = Array.from((await readStagedRecords(context, sobject, rows)).values());
    const sourceIds = staged.flatMap((record) => lookups.flatMap(({ name }) => (record[name] ? [String(record[name])] : [])));
    const parents = await ledger.getRecords(Array.from(new Set(sourceIds)));
    return parents.flatMap((parent) => (parent?.targetId ? [parent.targetId] : []));
  }

  /** What records may point at without anybody seeing it: the record is not found, or one of its lookups cannot be read */
  async function readUnseen(sobject: string, rows: LedgerRecord[], current: Map<string, SfRecord>): Promise<unknown[]> {
    const isMissing = ({ targetId }: LedgerRecord) => !current.has(to15(targetId ?? ''));
    const written = rows.filter(({ targetId }) => targetId);
    const updated = written.filter(({ beforeImages }) => beforeImages?.length);
    const seesAll = !written.some(isMissing) || (await canSeeEveryRecord(context, sobject));
    const images = await readImages(
      context,
      sobject,
      updated.filter((row) => !isMissing(row) || !seesAll),
    );
    const updatedValues = updated.flatMap((row) => {
      const { before = {}, after = {} } = images.get(row.sourceId) ?? {};
      const readable = current.get(to15(row.targetId ?? '')) ?? {};
      // One that was put back holds the old values again
      return [before, ...(row.state === 'undone' ? [] : [after])].flatMap((values) =>
        Object.keys(values).flatMap((fieldName) => (fieldName in readable ? [] : [values[fieldName]])),
      );
    });
    const inserted = written.filter((row) => row.state !== 'undone' && isInsertedByRun(row));
    if (!inserted.length || (await canSeeEveryRecord(context, sobject))) {
      return updatedValues;
    }
    const targetFields = new Set((await describe(sobject)).fields.map(({ name }) => name));
    return [
      ...updatedValues,
      ...(await readInsertedLookups(sobject, inserted.filter(isMissing), () => true)),
      ...(await readInsertedLookups(
        sobject,
        inserted.filter((row) => !isMissing(row)),
        (fieldName) => !targetFields.has(fieldName),
      )),
    ];
  }

  /** Holds the inserted records with these Ids that were not looked into yet */
  async function holdValues(values: unknown[]): Promise<void> {
    insertedObjects ??= findInsertedObjects();
    const objectsByPrefix = await insertedObjects;
    const output = new Map<string, Set<string>>();
    values.forEach((value) => {
      const referenced = typeof value === 'string' && value ? objectsByPrefix.get(getKeyPrefix(value)) : undefined;
      if (referenced && !checkedIds.has(to15(value as string))) {
        checkedIds.add(to15(value as string));
        output.set(referenced, (output.get(referenced) ?? new Set()).add(to15(value as string)));
      }
    });
    for (const [referenced, targetIds] of output) {
      await holdTargets(referenced, targetIds);
    }
  }

  async function keep(sobject: string, rows: LedgerRecord[]): Promise<void> {
    const kept = rows.flatMap((row) => [
      ...(row.targetId ? [row.targetId] : []),
      ...(!row.targetId || hasLostInsert(row) ? getPossibleMatches(row) : []),
    ]);
    if (kept.length) {
      const lookups = (await getLookups(sobject)).map(({ name }) => name);
      if (!(await insertedObjects)?.size) {
        return;
      }
      const current = await fetchCurrentValues(context, sobject, kept, lookups);
      await holdValues(Array.from(current.values()).flatMap((record) => lookups.map((fieldName) => record[fieldName])));
      await holdValues(await readUnseen(sobject, rows, current));
    }
    await keepLost(sobject, rows);
  }

  async function keepLost(sobject: string, rows: LedgerRecord[]): Promise<void> {
    const lost = rows.filter((row) => hasLostInsert(row) || (row.state === 'unknown' && row.action === 'insert'));
    if (lost.length && !(await canSeeEveryRecord(context, sobject))) {
      await holdValues(await readInsertedLookups(sobject, lost, () => true));
    }
  }

  const canReference = async (sobject: string) => (await getLookups(sobject)).length > 0;

  async function keepAllReferenced(sobjects: Iterable<string>): Promise<void> {
    const referenced = new Set<string>();
    for (const sobject of sobjects) {
      (await getLookups(sobject)).forEach(({ inserted }) => inserted.forEach((name) => referenced.add(name)));
    }
    for (const sobject of referenced) {
      await ledger.iterateRecords(
        { sobject, states: ['created', 'undoFailed'] },
        async (page) => {
          await hold(
            sobject,
            page.filter(({ action, targetId }) => action === 'insert' && !!targetId),
          );
        },
        context.recipe.options.batchSize,
      );
    }
  }

  async function hold(sobject: string, rows: LedgerRecord[]): Promise<void> {
    rows.forEach(({ targetId }) => targetId && heldIds.add(to15(targetId)));
    await keep(sobject, rows);
  }

  async function holdTargets(sobject: string, targetIds: Iterable<string>): Promise<void> {
    const wanted = new Set(Array.from(targetIds, to15));
    if (!wanted.size) {
      return;
    }
    const rows: LedgerRecord[] = [];
    await ledger.iterateRecords({ sobject, states: ['created', 'undoFailed'] }, async (page) => {
      rows.push(...page.filter(({ action, targetId }) => action === 'insert' && !!targetId && wanted.has(to15(targetId))));
    });
    await hold(sobject, rows);
  }

  const holdIds = (targetIds: Iterable<string>) => holdValues(Array.from(targetIds));

  return { heldIds, keep, keepLost, keepAllReferenced, canReference, hold, holdTargets, holdIds };
}
