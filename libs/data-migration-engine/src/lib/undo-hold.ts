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
  /** Holds back these inserted records themselves, and what they point at */
  hold(sobject: string, rows: LedgerRecord[]): Promise<void>;
  /** The same for records of which only the target Id is known */
  holdTargets(sobject: string, targetIds: Iterable<string>): Promise<void>;
}

/**
 * Works out which inserted records undo cannot delete without damaging a record that stays. The lookups are read from
 * the target and not from what was written, so a record is free again once nothing that stays points at it. Only for a
 * record that can no longer be seen, what was written is all there is to go by.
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

  /** What records point at that may still be there although they are not found, going by what the run wrote to them */
  async function readHidden(
    sobject: string,
    rows: LedgerRecord[],
    current: Map<string, SfRecord>,
    lookups: string[],
    isHeld: boolean,
  ): Promise<string[]> {
    const missing = rows.filter(({ targetId, state }) => targetId && state !== 'undone' && !current.has(to15(targetId)));
    const updated = missing.filter(({ beforeImages }) => beforeImages?.length);
    const inserted = isHeld ? missing.filter(({ action }) => action === 'insert') : [];
    if ((!updated.length && !inserted.length) || (await canSeeEveryRecord(context, sobject))) {
      return [];
    }
    const images = await readImages(context, sobject, updated);
    return [
      ...Array.from(images.values()).flatMap(({ after }) => lookups.map((fieldName) => after[fieldName])),
      ...(await readInsertedLookups(sobject, inserted)),
    ];
  }

  /** What was inserted is not kept, but the lookups of the source records say which inserted records it points at */
  async function readInsertedLookups(sobject: string, rows: LedgerRecord[]): Promise<string[]> {
    const lookups = (context.sourceDescribes[sobject]?.fields ?? []).filter(({ type }) => type === 'reference');
    const staged = Array.from((await readStagedRecords(context, sobject, rows)).values());
    const sourceIds = staged.flatMap((record) => lookups.flatMap(({ name }) => (record[name] ? [String(record[name])] : [])));
    const parents = await ledger.getRecords(Array.from(new Set(sourceIds)));
    return parents.flatMap((parent) => (parent?.targetId ? [parent.targetId] : []));
  }

  /** Object -> Ids of its records that these records point at and that were not looked into yet */
  async function findReferenced(
    sobject: string,
    rows: LedgerRecord[],
    targetIds: string[],
    objectsByPrefix: Map<string, string>,
    isHeld: boolean,
  ) {
    const output = new Map<string, Set<string>>();
    const inserted = new Set(objectsByPrefix.values());
    const { fields } = await describe(sobject);
    const lookups = fields
      .filter(({ type, referenceTo }) => type === 'reference' && referenceTo?.some((referenced) => inserted.has(referenced)))
      .map(({ name }) => name);
    if (!lookups.length) {
      return output;
    }
    const current = await fetchCurrentValues(context, sobject, targetIds, lookups);
    const values = Array.from(current.values()).flatMap((record) => lookups.map((fieldName) => record[fieldName]));
    values.push(...(await readHidden(sobject, rows, current, lookups, isHeld)));
    values.forEach((value) => {
      const referenced = value ? objectsByPrefix.get(getKeyPrefix(value)) : undefined;
      if (referenced && !checkedIds.has(to15(value))) {
        checkedIds.add(to15(value));
        output.set(referenced, (output.get(referenced) ?? new Set()).add(to15(value)));
      }
    });
    return output;
  }

  async function keepReferenced(sobject: string, rows: LedgerRecord[], isHeld: boolean): Promise<void> {
    const kept = rows.flatMap((row) => [
      ...(row.targetId ? [row.targetId] : []),
      ...(!row.targetId || hasLostInsert(row) ? getPossibleMatches(row) : []),
    ]);
    if (!kept.length) {
      return;
    }
    insertedObjects = insertedObjects ?? findInsertedObjects();
    for (const [referenced, targetIds] of await findReferenced(sobject, rows, kept, await insertedObjects, isHeld)) {
      await holdTargets(referenced, targetIds);
    }
  }

  const keep = (sobject: string, rows: LedgerRecord[]) => keepReferenced(sobject, rows, false);

  async function hold(sobject: string, rows: LedgerRecord[]): Promise<void> {
    rows.forEach(({ targetId }) => targetId && heldIds.add(to15(targetId)));
    await keepReferenced(sobject, rows, true);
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

  return { heldIds, keep, hold, holdTargets };
}
