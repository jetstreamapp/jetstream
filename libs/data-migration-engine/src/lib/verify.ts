import type { EngineContext } from './context';
import { checkpoint } from './context';
import { fetchBeforeImages } from './match';
import { to15 } from './soql';
import { bindLookups, collectLookupValues, readStagedRecords, transformRecord, valuesEqual } from './transform';
import type { LedgerRecord } from './types';

export interface VerifyMismatch {
  sobject: string;
  sourceId: string;
  targetId: string | null;
  field: string;
  expected: unknown;
  actual: unknown;
}

export interface VerifyResult {
  checked: number;
  missing: number;
  mismatches: VerifyMismatch[];
}

const MAX_MISMATCHES_KEPT = 500;

/**
 * Reads back what a run wrote and compares it with what it meant to write: every record exists, every copied value
 * arrived, and every lookup points at the migrated copy of what the source pointed at. Differences are usually
 * automation in the target (triggers, flows, defaults) changing values after the save.
 */
export async function runVerify(context: EngineContext, sampleEvery = 1): Promise<VerifyResult> {
  const result: VerifyResult = { checked: 0, missing: 0, mismatches: [] };
  for (const sobject of context.plan.order) {
    const objectPlan = context.plan.objects[sobject];
    const typesByTarget = new Map(objectPlan.fields.map(({ target, type }) => [target, type]));
    let pageNumber = 0;
    await context.ledger.iterateRecords(
      { sobject, states: ['created', 'updated', 'unchanged'] },
      async (page) => {
        checkpoint(context);
        if (pageNumber++ % sampleEvery !== 0) {
          return;
        }
        const rows = page.filter((row): row is LedgerRecord & { targetId: string } => !!row.targetId);
        const staged = await readStagedRecords(context, sobject, rows);
        const bindings = await bindLookups(context, collectLookupValues(objectPlan, Array.from(staged.values())));
        const expected = new Map(
          rows.map((row) => [
            row.sourceId,
            staged.has(row.sourceId) ? transformRecord(context, objectPlan, staged.get(row.sourceId) as object, bindings).payload : {},
          ]),
        );
        // A record that was updated never had its create-only fields written
        rows.forEach((row) => {
          if (row.state !== 'created') {
            const payload = expected.get(row.sourceId) ?? {};
            objectPlan.fields.filter(({ updateable }) => !updateable).forEach(({ target }) => delete payload[target]);
          }
        });
        const fields = Array.from(new Set(Array.from(expected.values()).flatMap((payload) => Object.keys(payload))));
        const actual = await fetchBeforeImages(
          context,
          sobject,
          rows.map(({ targetId }) => targetId),
          fields,
        );
        rows.forEach((row) => {
          const target = actual.get(to15(row.targetId));
          result.checked++;
          if (!target) {
            result.missing++;
            return;
          }
          Object.entries(expected.get(row.sourceId) ?? {}).forEach(([field, value]) => {
            if (
              value !== null &&
              !valuesEqual(value, target[field], typesByTarget.get(field) ?? 'string') &&
              result.mismatches.length < MAX_MISMATCHES_KEPT
            ) {
              result.mismatches.push({
                sobject,
                sourceId: row.sourceId,
                targetId: row.targetId,
                field,
                expected: value,
                actual: target[field],
              });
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
