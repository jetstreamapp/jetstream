import type { EngineContext } from './context';
import { DEFAULT_TIMING, NOOP_LOGGER } from './context';
import type { ErrorGroup } from './error-groups';
import { groupErrors } from './error-groups';
import { runExtract } from './extract';
import type { LoadOptions } from './load';
import { resetForRetry, runLoad } from './load';
import { canCreate, canUpdate } from './modes';
import type { PackageManifest, PackageReader, PackageWriter } from './package';
import { exportPackage, exportResults, stagePackage } from './package';
import type { DescribeMap } from './plan';
import { compilePlan } from './plan';
import { runPreflight } from './preflight';
import { isBoundByUpdate } from './prepare';
import type { LoadPreview } from './preview';
import { estimateApiCalls, previewLoad } from './preview';
import { getMatchPlanKey, getObjectSettings, getScopeObjects, normalizeRecipe } from './recipe';
import { runResolveReferences } from './resolve';
import { to15 } from './soql';
import { isUsableReference } from './transform';
import type {
  CompiledPlan,
  EngineLogger,
  EngineTiming,
  IdMapStore,
  Ledger,
  LedgerRecord,
  MigrationRecipe,
  OrgClient,
  OrgInfo,
  PlanProblem,
  PreflightIssue,
  ProgressListener,
  RecordDecision,
  RecordState,
  RunPhase,
  StagingStore,
} from './types';
import { MigrationCompileError, MigrationPausedError } from './types';
import type { UndoOptions, UndoPlan } from './undo';
import { planUndo, runUndo } from './undo';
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
  /** Where the records came from, when that is known without a source org: from a package or the stored snapshot */
  sourceInfo?: OrgInfo | null;
  timing?: Partial<EngineTiming>;
}

const DECIDABLE_STATES: RecordState[] = ['needsDecision', 'unknown'];
/** Undo has nothing left to do once no record is in one of these */
const NOT_UNDONE_STATES: RecordState[] = ['created', 'updated', 'undoFailed', 'unknown'];

function assertSameOrg(side: 'source' | 'target', stored: string | null, current: string | undefined) {
  if (stored && current && to15(stored) !== to15(current)) {
    throw new Error(`This migration belongs to another ${side} org. Connect the org it was started with.`);
  }
}

/**
 * Checks a migration against both orgs before anything is read: objects or access that are missing, and fields the
 * target requires that will have no value.
 */
export async function checkMigration(
  recipeInput: MigrationRecipe,
  source: OrgClient,
  target: OrgClient,
): Promise<{ plan: CompiledPlan; problems: PlanProblem[]; issues: PreflightIssue[] }> {
  const recipe = normalizeRecipe(recipeInput);
  const scopeObjects = getScopeObjects(recipe);
  const [sourceDescribes, targetDescribes, sourceGlobal] = await Promise.all([
    describeAll(source, scopeObjects),
    describeAll(target, scopeObjects),
    source.describeGlobal(),
  ]);
  const plan = compilePlan(recipe, sourceDescribes, targetDescribes, sourceGlobal);
  return { plan, problems: plan.problems, issues: runPreflight(recipe, plan, targetDescribes) };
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
    const [connectedSourceInfo, targetInfo, sourceDescribes, targetDescribes, sourceGlobal] = await Promise.all([
      options.source ? options.source.info() : null,
      options.target.info(),
      options.source ? describeAll(options.source, scopeObjects) : (options.sourceDescribes ?? {}),
      describeAll(options.target, scopeObjects),
      options.source ? options.source.describeGlobal() : [],
    ]);
    if (connectedSourceInfo && to15(connectedSourceInfo.orgId) === to15(targetInfo.orgId)) {
      throw new Error('The target org must be different from the source org.');
    }
    const sourceInfo = connectedSourceInfo ?? options.sourceInfo ?? null;
    const run = await options.ledger.getRun();
    if (run.targetOrgId) {
      // Opening a run never changes it. Another tab may have changed it since the recipe was read.
      assertSameOrg('target', run.targetOrgId, targetInfo.orgId);
      assertSameOrg('source', run.sourceOrgId, connectedSourceInfo?.orgId);
      if (JSON.stringify(normalizeRecipe(run.recipe)) !== JSON.stringify(recipe)) {
        throw new Error('The settings of this migration were changed somewhere else. Open it again to continue.');
      }
    } else {
      await options.ledger.patchRun({
        recipe,
        name: recipe.name,
        sourceOrgId: sourceInfo?.orgId ?? null,
        targetOrgId: targetInfo.orgId,
      });
    }
    const hasRead = run.extract.nodesDone.length > 0 || Object.values(run.stats).some(({ staged }) => staged > 0);
    const compile: EngineContext['compile'] = (otherRecipe, readFields) => {
      const compiled = compilePlan(otherRecipe, sourceDescribes, targetDescribes, sourceGlobal, readFields);
      return !options.source && options.keyPrefixes ? { ...compiled, keyPrefixes: options.keyPrefixes } : compiled;
    };
    const plan = compile(recipe, hasRead ? run.extract.readFields : undefined);
    return new MigrationController(
      {
        recipe,
        plan,
        compile,
        source: options.source,
        target: options.target,
        sourceInfo,
        targetInfo,
        sourceDescribes,
        targetDescribes,
        staging: options.staging,
        ledger: options.ledger,
        idMap: options.idMap ?? null,
        sourceOrgId: sourceInfo?.orgId ?? run.sourceOrgId,
        timing: { ...DEFAULT_TIMING, ...options.timing },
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
   * `ignoresProblems` is for stages that only look at what was written: a field or object that has gone from an org
   * since must not take away the way back.
   */
  private async runStage<T>(
    phase: RunPhase,
    stage: (context: EngineContext) => Promise<T>,
    { keepsRunStatus = false, ignoresProblems = false }: { keepsRunStatus?: boolean; ignoresProblems?: boolean } = {},
  ): Promise<T> {
    this.assertNotRunning();
    const errors = this.context.plan.problems.filter(({ severity }) => severity === 'error');
    if (errors.length && !ignoresProblems) {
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
        await ledger.patchRun({ status: 'running', message: undefined, messageCode: undefined });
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
        const code = paused ? undefined : (ex as { code?: unknown } | null)?.code;
        // When the ledger itself is what failed this write fails too, and the original error is the one to report
        await ledger
          .patchRun({ status: paused ? 'paused' : 'failed', message, messageCode: typeof code === 'string' ? code : undefined })
          .catch(() => undefined);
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
    const { phase } = await this.context.ledger.getRun();
    // Once records were written the run says why it stopped, which looking for matches does not change
    const hasWritten = ['loading', 'loaded', 'undoing', 'undone'].includes(phase);
    await this.runStage('resolving', (context) => runResolveReferences(context, onlyObjects, () => this.requireReview()), {
      keepsRunStatus: hasWritten,
    });
  }

  async preview(): Promise<LoadPreview[]> {
    return this.runStage('resolved', (context) => previewLoad(context), { keepsRunStatus: true });
  }

  /** Refuses to write before anything is changed, so the run keeps the status and message it has */
  private async assertCanWrite({ approvedUpdates }: LoadOptions) {
    this.assertNotRunning();
    const { needsReview } = await this.context.ledger.getRun();
    if (needsReview && !approvedUpdates) {
      throw new Error('The changes have to be reviewed before more records are written.');
    }
    const incomplete = (await this.preflight()).filter(({ kind }) => kind === 'policyIncomplete');
    if (incomplete.length) {
      throw new Error(incomplete.map(({ label, message }) => `${label}: ${message}`).join('\n'));
    }
  }

  /**
   * Staging -> target org. Also what "resume" does. Refused without a new approval once the settings, a decision or
   * a lookup changed after writing started.
   */
  async load(options: LoadOptions = {}): Promise<void> {
    await this.assertCanWrite(options);
    await this.runStage('loading', (context) => runLoad(context, options));
  }

  /**
   * What is already known to be rejected, from the target's metadata and the values that were read. With a preview only
   * the records it says will be written count.
   */
  async preflight(preview?: LoadPreview[]): Promise<PreflightIssue[]> {
    const { recipe, plan, targetDescribes, ledger } = this.context;
    const { stats } = await ledger.getRun();
    return runPreflight(recipe, plan, targetDescribes, stats, { preview, unresolvedObjects: await this.getUnresolvedObjects() });
  }

  /** Objects with a lookup that is copied and has no target record, so what the user chose for those applies */
  private async getUnresolvedObjects(): Promise<Set<string>> {
    const { recipe, plan, ledger } = this.context;
    const copied = new Set(plan.order.flatMap((sobject) => plan.objects[sobject].fields.map(({ source }) => `${sobject}.${source}`)));
    const output = new Set<string>();
    await ledger.iterateReferences({}, async (references) => {
      references
        .filter((reference) => !isUsableReference(reference, recipe) && Object.keys(reference.usedBy).some((field) => copied.has(field)))
        .forEach(({ sobject }) => output.add(sobject));
    });
    return output;
  }

  estimateApiCalls(preview: LoadPreview[]): number {
    return estimateApiCalls(this.context.recipe, preview, !!this.context.target.bulkSubmit);
  }

  async errorGroups(): Promise<ErrorGroup[]> {
    return groupErrors(this.context.ledger);
  }

  /** Puts failed and blocked records back in line and loads again */
  async retry(states: RecordState[] = ['failed', 'blocked'], options: LoadOptions = {}): Promise<void> {
    await this.assertCanWrite(options);
    await resetForRetry(this.context, states);
    await this.load(options);
  }

  /** What undo would do, without doing it */
  async previewUndo(): Promise<UndoPlan> {
    return this.runStage('undoing', (context) => planUndo(context), { keepsRunStatus: true, ignoresProblems: true });
  }

  async undo(options: UndoOptions = {}): Promise<void> {
    await this.runStage('undoing', (context) => runUndo(context, options), { ignoresProblems: true });
  }

  /** Reads back what was written and compares it with what was meant to be written */
  async verify(sampleEvery = 1): Promise<VerifyResult> {
    return this.runStage('loaded', (context) => runVerify(context, sampleEvery), { keepsRunStatus: true, ignoresProblems: true });
  }

  /** Points an outside reference at a target record chosen by the user. Null clears the choice. */
  async overrideReference(sourceId: string, target: { id: string; label?: string } | null): Promise<void> {
    this.assertNotRunning();
    const { phase } = await this.context.ledger.getRun();
    if (phase === 'undoing' || phase === 'undone') {
      throw new Error('This migration was undone, so its lookups can no longer be changed.');
    }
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
    await this.requireReview();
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
    await this.requeueBlockedBy([sourceId]);
  }

  /** What was approved no longer says what a run that has started writing will do next */
  private async requireReview() {
    const { ledger } = this.context;
    const { phase } = await ledger.getRun();
    if (phase === 'loading' || phase === 'loaded') {
      await ledger.patchRun({ needsReview: true });
    }
  }

  /** Settles records that are waiting for a decision (several possible matches, or an unknown outcome) */
  async decide(sourceIds: string[], decision: RecordDecision): Promise<void> {
    await this.commitDecisions(sourceIds.map((sourceId) => ({ sourceId, decision })));
  }

  /**
   * Settles records that each have exactly one possible match by pointing them at it, which is what confirming the
   * record found for a lost request comes down to. The record a lost insert became is not updated: it has its values
   * already. Records with no or several possible matches are left as they are. Resolves to the number of records
   * that were settled.
   */
  async acceptSuggestedTargets(sourceIds: string[]): Promise<number> {
    const rows = await this.context.ledger.getRecords(sourceIds);
    const decisions = rows
      .filter((row): row is LedgerRecord => !!row && DECIDABLE_STATES.includes(row.state) && row.candidateTargetIds?.length === 1)
      .map(({ sourceId, state, action, candidateTargetIds = [] }) => ({
        sourceId,
        isLostInsert: state === 'unknown' && action === 'insert',
        decision: {
          kind: state === 'unknown' && action === 'insert' ? ('link' as const) : ('target' as const),
          targetId: candidateTargetIds[0],
        },
      }));
    const confirmed = decisions.filter(({ isLostInsert }) => isLostInsert).map(({ decision }) => to15(decision.targetId));
    if (new Set(confirmed).size !== confirmed.length) {
      throw new Error('Some of these records have the same possible match. Settle those one at a time.');
    }
    await this.commitDecisions(decisions);
    return decisions.length;
  }

  /** Stores decisions as a unit: when one of them cannot be right, none is stored and the reason is thrown */
  private async commitDecisions(requested: { sourceId: string; decision: RecordDecision }[]) {
    this.assertNotRunning();
    if (!requested.length) {
      return;
    }
    const { ledger, recipe, targetDescribes } = this.context;
    const { phase } = await ledger.getRun();
    const isUndoing = phase === 'undoing' || phase === 'undone';
    if (isUndoing && requested.some(({ decision }) => decision.kind !== 'skip')) {
      throw new Error('This migration is being undone, so a record can only be left as it is.');
    }
    const decidableStates = isUndoing ? [...DECIDABLE_STATES, 'undoFailed'] : DECIDABLE_STATES;
    const rows = await ledger.getRecords(requested.map(({ sourceId }) => sourceId));
    // Modes that only link never update a match, so what is stored says what will happen
    const decisions = requested.map(({ sourceId, decision }, i) => {
      const writeMode = getObjectSettings(recipe, rows[i]?.sobject ?? '').writeMode;
      const isLink = decision.kind === 'target' && writeMode !== 'create' && !canUpdate(writeMode);
      return { sourceId, decision: isLink ? { kind: 'link' as const, targetId: decision.targetId } : decision };
    });
    /** Target record -> the source record that updates it */
    const chosen = new Map<string, string>();
    decisions.forEach(({ sourceId, decision }, i) => {
      const row = rows[i];
      if (!row || !decidableStates.includes(row.state)) {
        throw new Error('Some of these records were settled in the meantime. Reload the list and choose again.');
      }
      if (decision.kind === 'create' && row.state === 'unknown' && row.action === 'update') {
        throw new Error(`${row.name} was matched to an existing record, so it cannot be created.`);
      }
      if (decision.kind === 'create' && !canCreate(getObjectSettings(recipe, row.sobject).writeMode)) {
        throw new Error(`${row.sobject} records are not created with these settings. Match ${row.name} to an existing record or skip it.`);
      }
      const isOtherTarget =
        decision.kind === 'create' || (decision.kind !== 'skip' && to15(decision.targetId) !== to15(row.targetId ?? ''));
      if (isOtherTarget && isBoundByUpdate(row)) {
        // Undo restores the record that was changed, so the row cannot move on to another one
        throw new Error(`${row.name} may already have updated ${row.targetId}, so it can only be matched to that record or skipped.`);
      }
      if (decision.kind === 'target' || decision.kind === 'link') {
        const keyPrefix = targetDescribes[row.sobject]?.keyPrefix;
        if (keyPrefix && !decision.targetId.startsWith(keyPrefix)) {
          throw new Error(`${decision.targetId} is not a ${row.sobject} record.`);
        }
      }
      if (decision.kind === 'target') {
        const targetKey = to15(decision.targetId);
        if (chosen.has(targetKey)) {
          throw new Error(`Only one record can update ${decision.targetId}. Choose another record, or link to it without updating it.`);
        }
        chosen.set(targetKey, sourceId);
      }
    });
    if (chosen.size) {
      await ledger.iterateRecords({ states: ['created', 'updated', 'unchanged', 'pending'] }, async (others) => {
        others.forEach(({ sourceId, name, state, targetId, decision }) => {
          const takenId = state === 'pending' ? (decision?.kind === 'target' ? decision.targetId : null) : targetId;
          const chosenBy = takenId ? chosen.get(to15(takenId)) : undefined;
          if (chosenBy && chosenBy !== sourceId) {
            throw new Error(`${takenId} is already used by ${name}. Choose another record, or link to it without updating it.`);
          }
        });
      });
    }
    if (decisions.some(({ decision }) => decision.kind !== 'skip')) {
      await this.requireReview();
    }
    await ledger.updateRecords(
      decisions.map(({ sourceId, decision }, i) => {
        const row = rows[i] as LedgerRecord;
        if (isUndoing) {
          // The reason stays with the record: it says what may still be in the target
          return { sourceId, patch: { decision, decisionIsOutcome: true, state: 'skipped' } };
        }
        return {
          sourceId,
          patch: {
            decision,
            decisionPlan: getMatchPlanKey(getObjectSettings(recipe, row.sobject)),
            decisionIsOutcome: row.state === 'unknown',
            state: decision.kind === 'skip' ? 'skipped' : 'pending',
            error: undefined,
            batchId: undefined,
          },
        };
      }),
    );
    if (isUndoing) {
      await this.finishUndo();
      return;
    }
    await this.requeueBlockedBy(decisions.filter(({ decision }) => decision.kind !== 'skip').map(({ sourceId }) => sourceId));
  }

  /** An undo that only waited for the user to say what to leave alone is over once that is said */
  private async finishUndo() {
    const { ledger } = this.context;
    if (!(await ledger.countRecords({ states: NOT_UNDONE_STATES }))) {
      await ledger.patchRun({ phase: 'undone', status: 'idle', message: undefined, messageCode: undefined });
    }
  }

  /** Records held back by one of these, and the ones held back by those, are put back in line so Continue writes them */
  private async requeueBlockedBy(sourceIds: string[]) {
    const { ledger } = this.context;
    let settled = new Set(sourceIds);
    while (settled.size) {
      const requeued = new Set<string>();
      await ledger.iterateRecords({ states: ['blocked'] }, async (rows) => {
        const ready = rows.filter(({ blockedBy }) => blockedBy && settled.has(blockedBy));
        ready.forEach(({ sourceId }) => requeued.add(sourceId));
        await ledger.updateRecords(
          ready.map(({ sourceId }) => ({ sourceId, patch: { state: 'pending', error: undefined, blockedBy: undefined } })),
        );
      });
      settled = requeued;
    }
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
