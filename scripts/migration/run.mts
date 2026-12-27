/**
 * Runs a migration recipe headless, with the same engine the app uses.
 *
 *   pnpm migration:run scripts/migration/recipes/account-tree.json --source ent1.full --target ent1.partial
 *
 * Flags: --run <id> (resume an earlier run, with the recipe it was started with), --stage extract|preview|load|retry|undo|verify (default: all),
 *        --crash-after <n> (kill the process after n write requests, to test resume)
 */
import type { OrgClient } from '@jetstream/data-migration-engine';
import { MigrationController, MigrationPausedError } from '@jetstream/data-migration-engine';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FileLedger, FsStagingStore } from './lib/node-adapters.mts';
import { getOrgClient, parseArgs } from './lib/orgs.mts';

const { flags, positional } = parseArgs();
const [recipePath] = positional;
if (!recipePath || !flags.source || !flags.target) {
  console.error('Usage: run.mts <recipe.json> --source <alias> --target <alias> [--run <id>] [--stage <stage>]');
  process.exit(1);
}

const recipe = JSON.parse(readFileSync(recipePath, 'utf8'));
const runId = flags.run ?? `${recipe.id}-${Date.now().toString(36)}`;
const runDir = join(process.cwd(), 'tmp', 'migration-runs', runId);
mkdirSync(runDir, { recursive: true });

const source = await getOrgClient(flags.source);
let target: OrgClient = await getOrgClient(flags.target, { write: true });

if (flags['crash-after']) {
  // Simulates the tab being closed in the middle of a run: the request goes out, the process dies before the result is stored
  let remaining = Number(flags['crash-after']);
  const real = target;
  target = Object.create(real, {
    collections: {
      value: async (...args: Parameters<OrgClient['collections']>) => {
        const results = await real.collections(...args);
        if (args[0] !== 'delete' && --remaining <= 0) {
          console.log('CRASH: exiting after the request was sent and before its result was stored');
          process.exit(42);
        }
        return results;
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
try {
  if (stage === 'all' || stage === 'extract') {
    await controller.extract();
  }
  if (stage === 'all' || stage === 'preview') {
    console.table((await controller.preview()).map(({ samples: _samples, ...counts }) => counts));
  }
  if (stage === 'all' || stage === 'load') {
    await controller.load();
  }
  if (stage === 'retry') {
    // There is nobody to review the changes here, so what the preview says is approved
    const preview = await controller.preview();
    await controller.retry(undefined, { approvedUpdates: Object.fromEntries(preview.map(({ sobject, update }) => [sobject, update])) });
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
