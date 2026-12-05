import type { EngineContext } from './context';
import { NOOP_LOGGER } from './context';
import { runExtract } from './extract';
import type { LoadPreview, UndoOptions } from './load';
import { previewLoad, resetForRetry, runLoad, runUndo } from './load';
import type { PackageManifest, PackageReader, PackageWriter } from './package';
import { exportPackage, exportResults, stagePackage } from './package';
import type { DescribeMap } from './plan';
import { compilePlan } from './plan';
import { getScopeObjects, normalizeRecipe } from './recipe';
import { runResolveReferences } from './resolve';
import type {
  CompiledPlan,
  EngineLogger,
  IdMapStore,
  Ledger,
  LedgerRecord,
  MigrationRecipe,
  OrgClient,
  ProgressListener,
  RecordDecision,
  RecordState,
  RunPhase,
  StagingStore,
} from './types';
import { MigrationCompileError, MigrationPausedError } from './types';
import type { VerifyResult } from './verify';
import { runVerify } from './verify';

export interface MigrationControllerOptions {
  recipe: MigrationRecipe;
  /** Null when records come from a package rather than an org */
  source: OrgClient | null;
  target: OrgClient;
  staging: StagingStore;
  ledger: Ledger;
  idMap?: IdMapStore | null;
  logger?: EngineLogger;
  onProgress?: ProgressListener;
  /** Describes of the source objects, needed when there is no source org */
  sourceDescribes?: DescribeMap;
  /** Three character Id prefix -> sobject, needed when there is no source org */
  keyPrefixes?: Record<string, string>;
}

async function describeAll(client: OrgClient, sobjects: string[]): Promise<DescribeMap> {
  const output: DescribeMap = {};
  await Promise.all(
    sobjects.map(async (sobject) => {
      try {
        output[sobject] = await client.describe(sobject);
      } catch {
        // Reported by the plan as "does not exist in this org"
      }
    }),
  );
  return output;
}

/**
 * The one object the UI and scripts talk to. Each stage can be run on its own and run again: a stage picks up from
 * what the ledger says is done.
 */
export class MigrationController {
  private abortController: AbortController | null = null;

  private constructor(
    private context: Omit<EngineContext, 'signal' | 'progress'>,
    private onProgress: ProgressListener | undefined,
  ) {}

  static async create(options: MigrationControllerOptions): Promise<MigrationController> {
    const recipe = normalizeRecipe(options.recipe);
    const scopeObjects = getScopeObjects(recipe);
    const [sourceInfo, targetInfo, sourceDescribes, targetDescribes, sourceGlobal] = await Promise.all([
      options.source ? options.source.info() : null,
      options.target.info(),
      options.source ? describeAll(options.source, scopeObjects) : (options.sourceDescribes ?? {}),
      describeAll(options.target, scopeObjects),
      options.source ? options.source.describeGlobal() : [],
    ]);
    if (sourceInfo && sourceInfo.orgId.slice(0, 15) === targetInfo.orgId.slice(0, 15)) {
      throw new Error('The target org must be different from the source org.');
    }
    const plan = compilePlan(recipe, sourceDescribes, targetDescribes, sourceGlobal);
    if (!options.source && options.keyPrefixes) {
      plan.keyPrefixes = options.keyPrefixes;
    }
    await options.ledger.patchRun({ recipe, name: recipe.name, sourceOrgId: sourceInfo?.orgId ?? null, targetOrgId: targetInfo.orgId });
    return new MigrationController(
      {
        recipe,
        plan,
        source: options.source,
        target: options.target,
        sourceInfo,
        targetInfo,
        sourceDescribes,
        targetDescribes,
        staging: options.staging,
        ledger: options.ledger,
        idMap: options.idMap ?? null,
        logger: options.logger ?? NOOP_LOGGER,
      },
      options.onProgress,
    );
  }

  get plan(): CompiledPlan {
    return this.context.plan;
  }

  get recipe(): MigrationRecipe {
    return this.context.recipe;
  }

  get ledger(): Ledger {
    return this.context.ledger;
  }

  get orgs() {
    return { source: this.context.sourceInfo, target: this.context.targetInfo };
  }

  get describes() {
    return { source: this.context.sourceDescribes, target: this.context.targetDescribes };
  }

  get isRunning() {
    return !!this.abortController;
  }

  /** Stops at the next safe point. The stage that was running rejects with a MigrationPausedError. */
  pause() {
    this.abortController?.abort();
  }

  private assertNotRunning() {
    if (this.abortController) {
      throw new Error('This migration is already running');
    }
  }

  /**
   * Runs one stage at a time. `keepsRunStatus` is for stages that leave the run where it was (preview, verify): they
   * must not replace a `paused` or `failed` status, and its message, that a write stage left behind.
   */
  private async runStage<T>(
    phase: RunPhase,
    stage: (context: EngineContext) => Promise<T>,
    { keepsRunStatus = false }: { keepsRunStatus?: boolean } = {},
  ): Promise<T> {
    this.assertNotRunning();
    const errors = this.context.plan.problems.filter(({ severity }) => severity === 'error');
    if (errors.length) {
      throw new MigrationCompileError(errors);
    }
    const abortController = new AbortController();
    this.abortController = abortController;
    const { ledger } = this.context;
    const context: EngineContext = {
      ...this.context,
      signal: abortController.signal,
      progress: (event) => this.onProgress?.({ ...event, phase }),
    };
    // Everything that can fail, the first ledger write included, is inside the block that marks the stage as over.
    // A device that is out of space would otherwise leave the controller "running" until the screen is reopened.
    try {
      if (!keepsRunStatus) {
        await ledger.patchRun({ status: 'running', message: undefined });
      }
      const result = await stage(context);
      if (!keepsRunStatus) {
        await ledger.patchRun({ status: phase === 'loading' ? 'done' : 'idle' });
      }
      return result;
    } catch (ex) {
      // A request cut short by Pause fails with the transport's own "canceled" error, which is still a pause
      const paused = ex instanceof MigrationPausedError ? ex : abortController.signal.aborted ? new MigrationPausedError() : null;
      if (!keepsRunStatus) {
        const message = paused ? paused.message : ex instanceof Error ? ex.message : String(ex);
        // When the ledger itself is what failed this write fails too, and the original error is the one to report
        await ledger.patchRun({ status: paused ? 'paused' : 'failed', message }).catch(() => undefined);
      }
      throw paused ?? ex;
    } finally {
      this.abortController = null;
    }
  }

  /** Source org -> staging, then find the target records for everything referenced but not migrated */
  async extract(): Promise<void> {
    await this.runStage('extracting', async (context) => {
      await runExtract(context);
      await context.ledger.patchRun({ phase: 'resolving' });
      await runResolveReferences(context);
      await context.ledger.patchRun({ phase: 'resolved' });
    });
  }

  /** Reads again after the scope grew, for example when a referenced object was set to be brought along */
  async extractMore(): Promise<void> {
    this.assertNotRunning();
    const run = await this.context.ledger.getRun();
    await this.context.ledger.patchRun({ extract: { ...run.extract, done: false } });
    await this.extract();
  }

  /** Stages the rows of a package instead of reading a source org, then resolves its references against the target */
  async importPackage(reader: PackageReader, manifest: PackageManifest): Promise<void> {
    await this.runStage('extracting', async (context) => {
      if (!(await context.ledger.getRun()).extract.done) {
        await stagePackage(context, reader, manifest, (sobject, done) => context.progress({ step: 'extract', sobject, done }));
      }
      await context.ledger.patchRun({ phase: 'resolving' });
      await runResolveReferences(context);
      await context.ledger.patchRun({ phase: 'resolved' });
    });
  }

  /** Writes the staged records as a package that can be edited and loaded into any org */
  async exportPackage(writer: PackageWriter): Promise<PackageManifest> {
    return exportPackage(this.buildReadOnlyContext(), writer);
  }

  async exportResults(writer: PackageWriter, fileName?: string): Promise<number> {
    return exportResults(this.buildReadOnlyContext(), writer, fileName);
  }

  /** For work that only reads the ledger and staging, which is safe while nothing else is running */
  private buildReadOnlyContext(): EngineContext {
    return { ...this.context, signal: new AbortController().signal, progress: (event) => this.onProgress?.({ ...event, phase: 'loaded' }) };
  }

  /** Runs reference resolution again, for example after a policy was changed. Rows set by hand are kept. */
  async resolve(onlyObjects?: string[]): Promise<void> {
    await this.runStage('resolving', (context) => runResolveReferences(context, onlyObjects));
  }

  async preview(): Promise<LoadPreview[]> {
    return this.runStage('resolved', (context) => previewLoad(context), { keepsRunStatus: true });
  }

  /** Staging -> target org. Also what "resume" does. */
  async load(): Promise<void> {
    await this.runStage('loading', (context) => runLoad(context));
  }

  /** Puts failed and blocked records back in line and loads again */
  async retry(states: RecordState[] = ['failed', 'blocked']): Promise<void> {
    this.assertNotRunning();
    await resetForRetry(this.context, states);
    await this.load();
  }

  async undo(options: UndoOptions = {}): Promise<void> {
    await this.runStage('undoing', (context) => runUndo(context, options));
  }

  /** Reads back what was written and compares it with what was meant to be written */
  async verify(sampleEvery = 1): Promise<VerifyResult> {
    return this.runStage('loaded', (context) => runVerify(context, sampleEvery), { keepsRunStatus: true });
  }

  /** Points an outside reference at a target record chosen by the user. Null clears the choice. */
  async overrideReference(sourceId: string, target: { id: string; label?: string } | null): Promise<void> {
    const [reference] = await this.context.ledger.getReferences([sourceId]);
    if (!reference) {
      return;
    }
    if (target && reference.sobject !== 'Unknown') {
      // An Id of another object would only be rejected by Salesforce once the records that use it are written
      const keyPrefix = await this.context.target
        .describe(reference.sobject)
        .then((describe) => describe.keyPrefix)
        .catch(() => null);
      if (keyPrefix && !target.id.startsWith(keyPrefix)) {
        throw new Error(`${target.id} is not a ${reference.sobject} record.`);
      }
    }
    await this.context.ledger.putReferences([
      target
        ? {
            ...reference,
            targetId: target.id,
            targetLabel: target.label,
            method: 'override',
            matchedBy: 'Chosen by you',
            state: 'resolved',
            candidateTargetIds: undefined,
          }
        : { ...reference, targetId: null, targetLabel: undefined, method: 'none', matchedBy: undefined, state: 'unresolved' },
    ]);
  }

  /** Settles records that are waiting for a decision (several possible matches, or an unknown outcome) */
  async decide(sourceIds: string[], decision: RecordDecision): Promise<void> {
    await this.context.ledger.updateRecords(
      sourceIds.map((sourceId) => ({
        sourceId,
        patch:
          decision.kind === 'skip'
            ? { decision, state: 'skipped', error: undefined }
            : { decision, state: 'pending', error: undefined, batchId: undefined },
      })),
    );
    if (decision.kind !== 'skip') {
      await this.requeueBlockedBy(sourceIds);
    }
  }

  /**
   * Settles records that each have exactly one possible match by pointing them at it, which is what confirming the
   * record found for a lost request comes down to. Records with no or several possible matches are left as they
   * are. Resolves to the number of records that were settled.
   */
  async acceptSuggestedTargets(sourceIds: string[]): Promise<number> {
    const rows = await this.context.ledger.getRecords(sourceIds);
    const changes = rows
      .filter((row): row is LedgerRecord => !!row && row.candidateTargetIds?.length === 1)
      .map(({ sourceId, candidateTargetIds = [] }) => ({
        sourceId,
        patch: {
          decision: { kind: 'target' as const, targetId: candidateTargetIds[0] },
          state: 'pending' as const,
          error: undefined,
          batchId: undefined,
        },
      }));
    await this.context.ledger.updateRecords(changes);
    await this.requeueBlockedBy(changes.map(({ sourceId }) => sourceId));
    return changes.length;
  }

  /** Records that could not be written without one of these are put back in line, so Continue writes them too */
  private async requeueBlockedBy(sourceIds: string[]) {
    const decided = new Set(sourceIds);
    await this.context.ledger.iterateRecords({ states: ['blocked'] }, async (rows) => {
      await this.context.ledger.updateRecords(
        rows
          .filter(({ blockedBy }) => blockedBy && decided.has(blockedBy))
          .map(({ sourceId }) => ({ sourceId, patch: { state: 'pending', error: undefined, blockedBy: undefined } })),
      );
    });
  }

  async summary() {
    const [run, records, references] = await Promise.all([
      this.context.ledger.getRun(),
      this.context.ledger.summarize(),
      this.context.ledger.listReferenceObjects(),
    ]);
    return { run, records, references };
  }
}
