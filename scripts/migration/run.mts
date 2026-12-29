/**
 * Runs a migration recipe headless, with the same engine the app uses.
 *
 *   pnpm migration:run scripts/migration/recipes/account-tree.json --source ent1.full --target ent1.partial
 *
 * Flags: --run <id> (resume an earlier run, with the recipe it was started with), --stage extract|preview|load|settle|retry|undo|verify (default: all),
 *        --insert-not-migrated-before (objects that are only matched on earlier migrations: insert the records those do not know,
 *        which is refused otherwise),
 *        --crash-after <n> (kill the process after n write requests, to test resume)
 */
import type { LoadOptions, OrgClient } from '@jetstream/data-migration-engine';
import { hasWrittenRecords, MigrationController, MigrationPausedError } from '@jetstream/data-migration-engine';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FileIdMapStore, FileLedger, FsStagingStore } from './lib/node-adapters.mts';
import { getOrgClient, parseArgs } from './lib/orgs.mts';

const { flags, positional } = parseArgs();
const [recipePath] = positional;
if (!recipePath || !flags.source || !flags.target) {
  console.error('Usage: run.mts <recipe.json> --source <alias> --target <alias> [--run <id>] [--stage <stage>]');
  process.exit(1);
}

const recipeFile = JSON.parse(readFileSync(recipePath, 'utf8'));
// Nobody is there to check a first batch, so a run only pauses after it when the recipe says so
const recipe = { ...recipeFile, options: { canary: false, ...recipeFile.options } };
const runId = flags.run ?? `${recipe.id}-${Date.now().toString(36)}`;
const runsDir = join(process.cwd(), 'tmp', 'migration-runs');
const runDir = join(runsDir, runId);
mkdirSync(runDir, { recursive: true });

const source = await getOrgClient(flags.source);
let target: OrgClient = await getOrgClient(flags.target, { write: true });

if (flags['crash-after']) {
  // Simulates the tab being closed in the middle of a run: the request goes out, the process dies before the result is stored
  let remaining = Number(flags['crash-after']);
  const real = target;
  const countWrite = () => {
    if (--remaining <= 0) {
      console.log('CRASH: exiting after the request was sent and before its result was stored');
      process.exit(42);
    }
  };
  target = Object.create(real, {
    collections: {
      value: async (...args: Parameters<OrgClient['collections']>) => {
        const results = await real.collections(...args);
        if (args[0] !== 'delete') {
          countWrite();
        }
        return results;
      },
    },
    bulkSubmit: {
      value: async (...args: Parameters<NonNullable<OrgClient['bulkSubmit']>>) => {
        const result = await real.bulkSubmit?.(...args);
        countWrite();
        return result;
      },
    },
  });
}

const ledger = new FileLedger(join(runDir, 'ledger.json'), runId, recipe);
const staging = new FsStagingStore(join(runDir, 'staging'));
let lastLine = '';
// A run keeps the recipe it was started with. The file may have been changed since, and would not fit what was read.
const { recipe: storedRecipe } = await ledger.getRun();
if (flags.run && JSON.stringify(storedRecipe) !== JSON.stringify(recipe)) {
  console.warn('  [warn] The recipe file differs from the one this run was started with. The stored recipe is used.');
}
const controller = await MigrationController.create({
  recipe: storedRecipe,
  source,
  target,
  ledger,
  staging,
  idMap: new FileIdMapStore(runsDir),
  insertsUnknownRecords: flags['insert-not-migrated-before'] === 'true',
  logger: {
    info: (message, data) => console.log(`  [info] ${message}`, data ?? ''),
    warn: (message, data) => console.warn(`  [warn] ${message}`, data ?? ''),
  },
  onProgress: ({ step, sobject, done, total, message }) => {
    const line = `  ${step} ${sobject ?? ''} ${done ?? ''}${total ? `/${total}` : ''} ${message ?? ''}`;
    if (line !== lastLine && (!done || done % 1000 < 200 || done === total)) {
      console.log(line);
      lastLine = line;
    }
  },
});

console.log(`Run ${runId}: ${controller.orgs.source?.label} -> ${controller.orgs.target.label}`);
console.log(`Order: ${controller.plan.order.join(' > ')}`);
controller.plan.problems.forEach(({ severity, message }) => console.log(`  [${severity}] ${message}`));

const stage = flags.stage ?? 'all';
const started = Date.now();
// There is nobody to review the changes here, so what a preview of this start says is approved. A load on its own goes
// on with the review that was approved before, or without one.
let approval: LoadOptions = {};
async function preview() {
  const rows = await controller.preview();
  approval = rows.length ? { approvedReview: rows[0].reviewId } : {};
  return rows;
}
try {
  // A run that has written goes on with the records it has. Reading them again is refused.
  if (stage === 'extract' || (stage === 'all' && !(await hasWrittenRecords(ledger)))) {
    await controller.extract();
  }
  if (stage === 'all' || stage === 'preview') {
    console.table((await preview()).map(({ samples: _samples, ...counts }) => counts));
  }
  if (stage === 'all' || stage === 'load') {
    await controller.load(approval);
  }
  if (stage === 'settle') {
    // What confirming the records found for lost requests does in the app. The rest is then written by `retry`.
    const lost = Array.from(ledger.records.values()).filter(({ state }) => state === 'unknown');
    const settled = await controller.acceptSuggestedTargets(lost.map(({ sourceId }) => sourceId));
    console.log(`Settled ${settled} of ${lost.length} records with a lost response`);
  }
  if (stage === 'retry') {
    await preview();
    await controller.retry(undefined, approval);
  }
  if (stage === 'undo') {
    await controller.undo();
  }
  if (stage === 'all' || stage === 'verify') {
    const verify = await controller.verify();
    console.log(`Verify: ${verify.checked} checked, ${verify.missing} missing, ${verify.mismatchCount} mismatches`);
    console.table(verify.mismatches.slice(0, 20));
    console.table(verify.missingRecords.slice(0, 20));
  }
} catch (ex) {
  if (!(ex instanceof MigrationPausedError)) {
    ledger.save();
    throw ex;
  }
  console.log(`Paused: ${ex.message}`);
}
ledger.save();

const { run, records, references } = await controller.summary();
console.log(`\nPhase: ${run.phase}, status: ${run.status}, ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.table(records);
if (run.reviewDrift) {
  console.log(`No longer as reviewed: ${run.reviewDrift.count} ${run.reviewDrift.sobject}`);
  console.dir(run.reviewDrift.records.slice(0, 10), { depth: 4 });
}
console.log('References');
console.table(references);
const failures = Array.from(ledger.records.values()).filter(({ state }) =>
  ['failed', 'blocked', 'unknown', 'needsDecision'].includes(state),
);
if (failures.length) {
  console.table(
    failures
      .slice(0, 25)
      .map(({ sobject, name, state, error }) => ({ sobject, name, state, error: `${error?.code}: ${error?.message}`.slice(0, 140) })),
  );
}
console.log(`Run id: ${runId}`);
