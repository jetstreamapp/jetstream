import { canConfirmInsert, reconcileSentBatches, rememberLeft, rememberSkips, rememberTargets, repairHistory } from './batches';
import { carryOverChoices, PreviousRead } from './carry-over';
import type { CandidateComparison, CompareCandidatesOptions } from './compare-candidates';
import { compareCandidates } from './compare-candidates';
import type { EngineContext } from './context';
import { DEFAULT_TIMING, getDescribe, NOOP_LOGGER } from './context';
import type { ErrorGroup } from './error-groups';
import { groupErrors } from './error-groups';
import { runExtract } from './extract';
import type { HistoryGap } from './history-gate';
import { confirmHistoryGap, describeHistoryGap, findHistoryGaps } from './history-gate';
import type { LoadOptions } from './load';
import { resetForRetry, runLoad } from './load';
import { getRemembered, SAME_ID } from './match';
import { canCreate, canUpdate } from './modes';
import { canChooseAgain, getAskedAgainPatch, getSkippedOutcomeError, mayHaveBeenWritten, type OwnDecisions } from './own-decisions';
import type { PackageManifest, PackageReader, PackageWriter, ResultRow } from './package';
import { exportPackage, exportResults, iterateResults, stagePackage } from './package';
import { assertPackageTarget, countHistory, findPackageHistory, getPackageHistoryKey, getPackageSourceOrgId } from './package-history';
import type { DescribeMap } from './plan';
import { compilePlan } from './plan';
import { runPreflight } from './preflight';
import { isBoundByUpdate, TARGET_NOT_VISIBLE_CODE } from './prepare';
import type { LoadPreview } from './preview';
import { estimateApiCalls, previewLoad, settleBeforeReview } from './preview';
import { getMatchPlanKey, getObjectSettings, getScopeObjects, normalizeRecipe } from './recipe';
import { createIdentityHider, runResolveReferences } from './resolve';
import { isApprovalOutdated, isReviewCurrent, markReviewOutdated, mustReview } from './review';
import { askSkippedAgain, getQuestion } from './skipped-before';
import { to15 } from './soql';
import { withDecodedChunks } from './staging-cache';
import {
  assertNothingWritten,
  countLostOutcomes,
  createResultHider,
  getStoredMatchProblems,
  hasLostInsert,
  hasPendingRewrites,
  hasSomethingToUndo,
  hasWrittenRecords,
  isOutcomeLost,
  isRestorableSkip,
  mayHaveWritten,
  syncStoredFields,
} from './stored-fields';
import { assertTargetAllowed, readStoredTarget } from './target-policy';
import { isUsableReference } from './transform';
import type {
  CompiledPlan,
  EngineLogger,
  EngineTiming,
  IdMapStore,
  Ledger,
  LedgerRecord,
  LedgerReference,
  MigrationRecipe,
  OrgClient,
  OrgInfo,
  PlanProblem,
  PreflightIssue,
  PreviousRun,
  ProgressListener,
  RecordDecision,
  RecordState,
  RunPhase,
  StagingStore,
} from './types';
import { MigrationCompileError, MigrationPausedError } from './types';
import type { UndoOptions, UndoPlan } from './undo';
import { planUndo, runUndo } from './undo';
import { getUnreadObjects } from './unread-objects';
import type { VerifyResult } from './verify';
import { runVerify } from './verify';
import { hasWorkLeft } from './work-left';
import { refreshWrittenLater } from './written-later';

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
  /** For runs without a user: inserts what no earlier migration knows, where nothing else is matched on, without asking */
  insertsUnknownRecords?: boolean;
  /** Describes of the source objects, needed when there is no source org */
  sourceDescribes?: DescribeMap;
  /** Three character Id prefix -> sobject, needed when there is no source org */
  keyPrefixes?: Record<string, string>;
  /** Where the records came from, when that is known without a source org: from a package or the stored snapshot */
  sourceInfo?: OrgInfo | null;
  timing?: Partial<EngineTiming>;
}

export interface DecisionOptions {
  /**
   * Source record Id -> the possible matches the user chose from. When those are not the ones that are stored now, the
   * choice was made from an outdated list and nothing is stored.
   */
  expectedCandidates?: Record<string, string[]>;
}

const MAX_OWN_DECISIONS = 5000;

const DECIDABLE_STATES: RecordState[] = ['needsDecision', 'unknown'];
/** Undo has nothing left to do once no record is in one of these */
const NOT_UNDONE_STATES: RecordState[] = ['created', 'updated', 'undoFailed', 'unknown'];

function assertSameOrg(side: 'source' | 'target', stored: string | null, current: string | undefined) {
  if (stored && current && to15(stored) !== to15(current)) {
    throw new Error(`This migration belongs to another ${side} org. Connect the org it was started with.`);
  }
}

/** The stored number is behind after a crash, and missing in runs from an earlier version */
async function recountLostOutcomes(ledger: Ledger, pageSize?: number) {
  const skippedOutcomes = await countLostOutcomes(ledger, pageSize);
  if (skippedOutcomes !== ((await ledger.getRun()).skippedOutcomes ?? 0)) {
    await ledger.patchRun({ skippedOutcomes });
  }
}

const isUndoPhase = (phase: RunPhase) => phase === 'undoing' || phase === 'undone';

/** The problems that stop a stage. Records can be read before it is said how they are matched. */
const getErrors = (problems: PlanProblem[], isReading: boolean) =>
  problems.filter(({ severity, code }) => severity === 'error' && !(isReading && code === 'MATCH_KEY_MISSING'));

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
    assertTargetAllowed(target),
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
    /**
     * Why this migration can only be looked at: its target is not a sandbox, or could not be checked. It stays that way
     * until the migration is opened again, because what is known about the target is incomplete.
     */
    readonly readOnlyReason: string | null,
  ) {}

  static async create(options: MigrationControllerOptions): Promise<MigrationController> {
    const recipe = normalizeRecipe(options.recipe);
    const scopeObjects = getScopeObjects(recipe);
    const { targetOrgId: storedTargetOrgId } = await options.ledger.getRun();
    const [connectedSourceInfo, { info: targetInfo, readOnlyReason }, sourceDescribes, describedTarget, sourceGlobal] = await Promise.all([
      options.source ? options.source.info() : null,
      storedTargetOrgId
        ? readStoredTarget(options.target, storedTargetOrgId)
        : assertTargetAllowed(options.target).then((info) => ({ info, readOnlyReason: null })),
      options.source ? describeAll(options.source, scopeObjects) : (options.sourceDescribes ?? {}),
      describeAll(options.target, scopeObjects),
      options.source ? options.source.describeGlobal() : [],
    ]);
    // Without the target its objects are taken to be those of the source, so what was read can be shown and exported
    const targetDescribes = readOnlyReason ? { ...sourceDescribes, ...describedTarget } : describedTarget;
    const sourceInfo = connectedSourceInfo ?? options.sourceInfo ?? null;
    const run = await options.ledger.getRun();
    // Checked on everything that says where the records came from, so a package or a run without its source is covered
    const sourceOrgIds = [connectedSourceInfo?.orgId, options.sourceInfo?.orgId, run.sourceOrgId];
    if (sourceOrgIds.some((orgId) => orgId && to15(orgId) === to15(targetInfo.orgId))) {
      throw new Error('The target org must be different from the source org.');
    }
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
        sourceOrgId: sourceInfo?.orgId || null,
        targetOrgId: targetInfo.orgId,
      });
    }
    const hasRead = run.extract.nodesDone.length > 0 || Object.values(run.stats).some(({ staged }) => staged > 0);
    const compile: EngineContext['compile'] = (otherRecipe, readFields) => {
      const compiled = compilePlan(otherRecipe, sourceDescribes, targetDescribes, sourceGlobal, readFields);
      return !options.source && options.keyPrefixes ? { ...compiled, keyPrefixes: options.keyPrefixes } : compiled;
    };
    const plan = compile(recipe, hasRead ? run.extract.readFields : undefined);
    const controller = new MigrationController(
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
        sourceOrgId: sourceInfo?.orgId || run.sourceOrgId,
        insertsUnknownRecords: options.insertsUnknownRecords,
        timing: { ...DEFAULT_TIMING, ...options.timing },
        logger: options.logger ?? NOOP_LOGGER,
      },
      options.onProgress,
      readOnlyReason,
    );
    if (!readOnlyReason) {
      await repairHistory(controller.context);
    }
    await recountLostOutcomes(options.ledger);
    return controller;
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

  /** Comes before anything that changes the target org or what is stored about the migration */
  private assertCanChange() {
    this.assertNotRunning();
    if (this.readOnlyReason) {
      throw new Error(this.readOnlyReason);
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
    this.assertCanChange();
    const isReading = phase === 'extracting' || phase === 'resolving';
    const errors = getErrors(this.context.plan.problems, isReading);
    const hasErrors = errors.length > 0 && !ignoresProblems;
    const abortController = new AbortController();
    this.abortController = abortController;
    const { ledger } = this.context;
    const context: EngineContext = {
      ...this.context,
      staging: withDecodedChunks(this.context.staging),
      signal: abortController.signal,
      progress: (event) => this.onProgress?.({ ...event, phase }),
    };
    // Everything that can fail, the first ledger write included, is inside the block that marks the stage as over.
    // A device that is out of space would otherwise leave the controller "running" until the screen is reopened.
    try {
      if (!keepsRunStatus && !hasErrors) {
        await ledger.patchRun({ status: 'running', message: undefined, messageCode: undefined });
      }
      if (!ignoresProblems) {
        // First, so that no stage works with values of a field that was excluded or masked since. An error in the
        // settings is no reason to keep them either.
        await syncStoredFields(context);
        const matchProblems = isReading ? [] : getStoredMatchProblems(context.plan, await ledger.getRun());
        if (hasErrors || matchProblems.length) {
          throw new MigrationCompileError(hasErrors ? errors : matchProblems);
        }
      }
      const result = await stage(context);
      if (!keepsRunStatus) {
        await ledger.patchRun({ status: phase === 'loading' ? 'done' : 'idle' });
      }
      return result;
    } catch (ex) {
      // A request cut short by Pause fails with the transport's own "canceled" error, which is still a pause
      const paused = ex instanceof MigrationPausedError ? ex : abortController.signal.aborted ? new MigrationPausedError() : null;
      if (!keepsRunStatus && !hasErrors) {
        const message = paused ? paused.message : ex instanceof Error ? ex.message : String(ex);
        const code = paused ? undefined : (ex as { code?: unknown } | null)?.code;
        // When the ledger itself is what failed this write fails too, and the original error is the one to report
        await ledger
          .patchRun({ status: paused ? 'paused' : 'failed', message, messageCode: typeof code === 'string' ? code : undefined })
          .catch(() => undefined);
      }
      throw paused ?? ex;
    } finally {
      // Also when it stops halfway. The error it stopped with is the one to report.
      await recountLostOutcomes(ledger, context.recipe.options.batchSize).catch((ex) =>
        context.logger.warn('Records with a lost response could not be counted', { message: String(ex) }),
      );
      this.abortController = null;
    }
  }

  /**
   * Source org -> staging, then find the target records for everything referenced but not migrated. A migration that
   * takes the place of another one (`LedgerRun.replaces`) is given that one as `previous`: records its selection did
   * not change are taken from there, and so are the choices that still apply. Without it everything is read.
   */
  async extract({ previous = null }: { previous?: PreviousRun | null } = {}): Promise<void> {
    await this.assertCanRead();
    await this.runStage('extracting', async (context) => {
      await markReviewOutdated(context);
      const { replaces, carriedOver } = await context.ledger.getRun();
      const isReplacing = !!replaces && !carriedOver;
      await runExtract(context, isReplacing && previous && !replaces.readsAgain ? await PreviousRead.open(context, previous) : null);
      if (isReplacing) {
        await context.ledger.patchRun({ carriedOver: await carryOverChoices(context, previous) });
      }
      await context.ledger.patchRun({ phase: 'resolving' });
      await runResolveReferences(context);
      await context.ledger.patchRun({ phase: 'resolved' });
    });
  }

  /** Asks the ledger, because another tab may have written since this one was opened */
  async assertCanRead(): Promise<void> {
    this.assertCanChange();
    await assertNothingWritten(this.context.ledger);
  }

  /** Reads again after the scope grew, for example when a referenced object was set to be brought along */
  async extractMore(): Promise<void> {
    await this.assertCanRead();
    const run = await this.context.ledger.getRun();
    await this.context.ledger.patchRun({ extract: { ...run.extract, done: false } });
    await this.extract();
  }

  /**
   * Stages the rows of a package instead of reading a source org, then resolves its references against the target.
   * Objects with records an earlier migration already wrote are set to match those instead of inserting them again.
   */
  async importPackage(reader: PackageReader, manifest: PackageManifest): Promise<void> {
    await this.assertCanRead();
    await this.runStage('extracting', async (context) => {
      const isStaged = (await context.ledger.getRun()).extract.done;
      if (!isStaged) {
        await assertPackageTarget(context.target, reader, manifest);
      }
      if (!context.sourceOrgId) {
        const sourceOrgId = getPackageSourceOrgId(manifest) ?? getPackageHistoryKey(manifest);
        await context.ledger.patchRun({ sourceOrgId });
        this.context = { ...this.context, sourceOrgId };
      }
      if (!isStaged) {
        await stagePackage(context, reader, manifest, (sobject, done) => context.progress({ step: 'extract', sobject, done }));
      }
      await this.applyPackageHistory({ ...context, sourceOrgId: this.context.sourceOrgId });
      await context.ledger.patchRun({ phase: 'resolving' });
      await runResolveReferences({ ...context, ...this.context, staging: context.staging });
      await context.ledger.patchRun({ phase: 'resolved' });
    });
  }

  /**
   * Has objects of a package match the records earlier migrations wrote, unless the user chose otherwise. The recipe
   * goes up a revision with it, like for any other change of the settings.
   */
  private async applyPackageHistory(context: EngineContext) {
    const { ledger, compile } = context;
    const run = await ledger.getRun();
    let { recipe } = context;
    if (context.idMap) {
      const found = await findPackageHistory(context, run.packageHistory);
      const changed = normalizeRecipe(found.recipe);
      const isChanged = JSON.stringify(changed) !== JSON.stringify(recipe);
      if (isChanged) {
        await this.keepDecisions(context, changed);
      }
      recipe = changed;
      await ledger.patchRun({
        packageHistory: found.history,
        ...(isChanged ? { recipe, recipeRevision: (run.recipeRevision ?? 0) + 1 } : {}),
        // What was approved for the records that are left was approved with the settings from before
        ...(isChanged && (run.phase === 'loading' || run.phase === 'loaded') ? { needsReview: true } : {}),
      });
    }
    // The same plan as when the migration is opened again: these settings, and only the columns the package has
    this.context = { ...this.context, recipe, plan: compile(recipe, run.extract.readFields) };
  }

  /** Decisions are void once the user changes how records are matched. This change is not the user's, so they stay. */
  private async keepDecisions({ ledger, recipe, plan }: EngineContext, changed: MigrationRecipe) {
    for (const sobject of plan.order) {
      const [before, after] = [recipe, changed].map((settings) => getMatchPlanKey(getObjectSettings(settings, sobject)));
      if (before !== after) {
        await ledger.iterateRecords({ sobject }, async (rows) => {
          await ledger.updateRecords(
            rows
              .filter(({ decision, decisionPlan }) => decision && decisionPlan === before)
              .map(({ sourceId }) => ({ sourceId, patch: { decisionPlan: after } })),
          );
        });
      }
    }
  }

  /** Whether it is known what earlier migrations did with the records of this source */
  get canMatchPreviousRun() {
    return !!this.context.idMap && !!this.context.sourceOrgId;
  }

  /**
   * Records still to be written that an earlier migration already wrote or linked, for the objects that are always
   * inserted. Those get another copy.
   */
  async countRepeatedCopies(): Promise<Record<string, number>> {
    const context: EngineContext = { ...this.buildReadOnlyContext(), progress: () => undefined };
    const { plan } = context;
    const counts: Record<string, number> = {};
    for (const sobject of plan.order.filter((name) => plan.objects[name].settings.writeMode === 'create')) {
      const { matched, linked = 0 } = await countHistory(context, sobject);
      if (matched + linked) {
        counts[sobject] = matched + linked;
      }
    }
    return counts;
  }

  /** What the user has to decide before a review, because the history an object goes by does not cover its records */
  async getHistoryGaps(): Promise<HistoryGap[]> {
    return findHistoryGaps({ ...this.buildReadOnlyContext(), progress: () => undefined });
  }

  /** The user says that exactly the records of this gap are new. That belongs to this run and never becomes a setting. */
  async confirmInserts(gap: Pick<HistoryGap, 'sobject' | 'key'>): Promise<void> {
    this.assertCanChange();
    const abortController = new AbortController();
    this.abortController = abortController;
    try {
      const context = { ...this.buildReadOnlyContext(), signal: abortController.signal };
      await markReviewOutdated(context);
      await confirmHistoryGap(context, gap);
    } finally {
      this.abortController = null;
    }
  }

  /** The fields of an object that is looked up to but not migrated. Null for an org that is not connected. */
  async describeReference(sobject: string) {
    const context = this.buildReadOnlyContext();
    const [source, target] = await Promise.all([getDescribe(context, 'source', sobject), getDescribe(context, 'target', sobject)]);
    return { source, target };
  }

  /** Shows a record next to the target records it could be matched to. Only reads. */
  async compareCandidates(sourceId: string, targetIds: string[], options?: CompareCandidatesOptions): Promise<CandidateComparison> {
    return compareCandidates(this.buildReadOnlyContext(), sourceId, targetIds, options);
  }

  /** What would keep records from being read with these settings, asked before they are stored. Only reads. */
  async getReadProblems(recipeInput: MigrationRecipe): Promise<PlanProblem[]> {
    const context = this.buildReadOnlyContext();
    const recipe = normalizeRecipe(recipeInput);
    await Promise.all(
      getScopeObjects(recipe).flatMap((sobject) => [
        this.assertChecked(context, 'source', sobject),
        this.assertChecked(context, 'target', sobject),
      ]),
    );
    const { extract } = await context.ledger.getRun();
    return getErrors(context.compile(recipe, extract.readFields).problems, true);
  }

  /** Tells an object the org does not have, which the plan reports, from one that could not be looked at */
  private async assertChecked(context: EngineContext, side: 'source' | 'target', sobject: string) {
    const client = context[side];
    if (!client || (await getDescribe(context, side, sobject))) {
      return;
    }
    try {
      await client.describe(sobject);
    } catch (ex) {
      const isListed = await client.describeGlobal().then(
        (listed) => listed.some(({ name }) => name === sobject),
        () => true,
      );
      if (isListed) {
        throw new Error(`${sobject} could not be checked. ${ex instanceof Error ? ex.message : String(ex)}`);
      }
    }
  }

  /**
   * Records as they may be shown: names and messages can have values that were excluded or masked after writing started,
   * and what holds a record back can have been undone.
   */
  async getShownRecords(rows: LedgerRecord[]): Promise<LedgerRecord[]> {
    const context = this.buildReadOnlyContext();
    const hideValues = await createResultHider(context);
    return hideValues(await refreshWrittenLater(context, rows));
  }

  /** Whether stored values still have to be removed or masked, because the settings changed or that was interrupted */
  async hasStoredFieldChanges(): Promise<boolean> {
    return hasPendingRewrites(this.buildReadOnlyContext());
  }

  /** Removes or masks what is stored of fields that were excluded or masked after they were read. Every stage starts with this. */
  async applyStoredFieldChanges(): Promise<void> {
    this.assertCanChange();
    await this.syncStoredValues();
  }

  private async syncStoredValues() {
    const abortController = new AbortController();
    this.abortController = abortController;
    try {
      await syncStoredFields({ ...this.buildReadOnlyContext(), signal: abortController.signal });
    } catch (ex) {
      throw abortController.signal.aborted ? new MigrationPausedError() : ex;
    } finally {
      this.abortController = null;
    }
  }

  /** Files must not be made from values that were excluded or masked since. This only changes what is on this device. */
  private async syncBeforeExport() {
    if (await this.hasStoredFieldChanges()) {
      this.assertNotRunning();
      await this.syncStoredValues();
    }
  }

  /** Writes the staged records as a package that can be edited and loaded into any org */
  async exportPackage(writer: PackageWriter): Promise<PackageManifest> {
    await this.syncBeforeExport();
    return exportPackage(this.buildReadOnlyContext(), writer);
  }

  async exportResults(writer: PackageWriter, fileName?: string): Promise<number> {
    await this.syncBeforeExport();
    return exportResults(this.buildReadOnlyContext(), writer, fileName);
  }

  /** The rows of a results file, for a file in another format. Reading the ledger instead could give away hidden values. */
  async iterateResults(onPage: (rows: ResultRow[]) => Promise<void>): Promise<void> {
    await this.syncBeforeExport();
    await iterateResults(this.buildReadOnlyContext(), onPage);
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
    await this.runStage(
      'resolving',
      async (context) => {
        await markReviewOutdated(context);
        await runResolveReferences(context, onlyObjects, () => this.requireReview());
      },
      { keepsRunStatus: hasWritten },
    );
  }

  /**
   * What a load would do, record by record. That is stored as a review, which `load` and `retry` take the Id of
   * (`LoadPreview.reviewId`): from then on nothing is written that this did not show.
   */
  async preview(): Promise<LoadPreview[]> {
    return this.runStage(
      'resolved',
      async (context) => {
        await settleBeforeReview(context);
        const { packageHistory, phase } = await context.ledger.getRun();
        if (packageHistory && phase !== 'undoing' && phase !== 'undone') {
          // Another migration may have written the same records since the package was opened
          await this.applyPackageHistory(context);
        }
        const current = { ...context, ...this.context, staging: context.staging };
        await this.assertAddedIsRead(current);
        await this.assertHistoryIsComplete(current);
        const preview = await previewLoad(current);
        await this.clearFailedMatching();
        return preview;
      },
      { keepsRunStatus: true },
    );
  }

  /** A review that worked is based on matches that are fine, so an earlier attempt to look for them is no longer of interest */
  private async clearFailedMatching() {
    const { ledger } = this.context;
    const { phase, status, extract } = await ledger.getRun();
    if (phase === 'resolved' && extract.done && status !== 'idle') {
      await ledger.patchRun({ status: 'idle', message: undefined, messageCode: undefined });
    }
  }

  /** Refuses to leave lookups blank because the records they point at were added but never read */
  private async assertAddedIsRead({ ledger, recipe }: EngineContext) {
    const unread = getUnreadObjects(recipe, await ledger.getRun(), await ledger.listReferenceObjects());
    // Nothing can be read any more once records were written, so refusing would leave no way on
    if (unread.length && !(await hasWrittenRecords(ledger))) {
      throw new MigrationCompileError(
        unread.map((sobject) => ({
          severity: 'error',
          sobject,
          message: `${sobject} was added to the migration, but its records have not been read yet. Read them first.`,
        })),
      );
    }
  }

  /** Refuses to insert records nobody was asked about, although nothing can tell whether the target has them */
  private async assertHistoryIsComplete(context: EngineContext) {
    const gaps = await findHistoryGaps(context);
    if (gaps.length) {
      throw new MigrationCompileError(
        gaps.map((gap) => ({
          severity: 'error',
          sobject: gap.sobject,
          message: describeHistoryGap(gap, context.plan.objects[gap.sobject].label),
        })),
      );
    }
  }

  /** Refuses to write before anything is changed, so the run keeps the status and message it has */
  private async assertCanWrite(options: LoadOptions) {
    this.assertCanChange();
    await assertTargetAllowed(this.context.target);
    const run = await this.context.ledger.getRun();
    if ('approvedReview' in options) {
      // Also when it is given without a value: an approval of nothing must not pass for a run nobody has to approve
      if (options.approvedReview === undefined || !isReviewCurrent(run, options.approvedReview, this.context.recipe)) {
        throw new Error('Something changed since this review was made. Refresh the review, then approve it again.');
      }
    } else if (options.requireReview ? mustReview(run) : isApprovalOutdated(run)) {
      throw new Error('The changes have to be reviewed before more records are written.');
    }
    const { plan } = this.context;
    const unmasked = (await hasWrittenRecords(this.context.ledger))
      ? plan.order.filter((sobject) => {
          const stored = run.extract.masked?.[sobject];
          const { masks, fields } = plan.objects[sobject];
          return (
            stored &&
            masks.some(
              ({ field }) =>
                fields.some(({ source }) => source === field) && !stored.masks.some((storedMask) => storedMask.field === field),
            )
          );
        })
      : [];
    if (unmasked.length) {
      // The stored values stay as they are once records were written, so the rest would be written unmasked
      throw new Error(`Masking was added to ${unmasked.join(', ')} after records were written. Remove it, or start a new migration.`);
    }
    const incomplete = (await this.preflight()).filter(({ kind }) => kind === 'policyIncomplete');
    if (incomplete.length) {
      throw new Error(incomplete.map(({ label, message }) => `${label}: ${message}`).join('\n'));
    }
    // A review looked at this already, and nothing is written that it did not show
    if (options.approvedReview === undefined && run.approvedReview === undefined) {
      await this.assertAddedIsRead(this.buildReadOnlyContext());
      await this.assertHistoryIsComplete(this.buildReadOnlyContext());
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

  /** Whether there may be something to undo */
  async mayHaveWritten(): Promise<boolean> {
    return mayHaveWritten(this.context.ledger);
  }

  /** Whether another start could still write anything. Only then is there something to review. */
  async canStillWrite(): Promise<boolean> {
    return hasWorkLeft(this.context);
  }

  /** An undo ends a migration, so one with nothing to take back leaves it as it is: it can still go on */
  private async hasUndoWork(): Promise<boolean> {
    const { ledger } = this.context;
    const { phase } = await ledger.getRun();
    if (isUndoPhase(phase)) {
      return true;
    }
    if ((await ledger.listBatches('sent')).length) {
      await this.runStage('undoing', (context) => reconcileSentBatches(context), { keepsRunStatus: true, ignoresProblems: true });
    }
    return hasSomethingToUndo(ledger);
  }

  async undo(options: UndoOptions = {}): Promise<void> {
    this.assertCanChange();
    await assertTargetAllowed(this.context.target);
    if (!(await this.hasUndoWork())) {
      return;
    }
    await this.runStage('undoing', (context) => runUndo(context, options), { ignoresProblems: true });
  }

  /** Reads back what was written and compares it with what was meant to be written */
  async verify(sampleEvery = 1): Promise<VerifyResult> {
    return this.runStage(
      'loaded',
      async (context) => {
        const result = await runVerify(context, sampleEvery);
        // The names are shown and downloaded, and may have been masked or excluded since the records were written
        const rows = await context.ledger.getRecords(result.missingRecords.map(({ sourceId }) => sourceId));
        const hideValues = await createResultHider(context);
        const shown = await hideValues(rows.filter((row) => !!row));
        const names = new Map(shown.map(({ sourceId, name }) => [sourceId, name]));
        return {
          ...result,
          missingRecords: result.missingRecords.map((record) => ({ ...record, name: names.get(record.sourceId) ?? record.sourceId })),
        };
      },
      { keepsRunStatus: true, ignoresProblems: true },
    );
  }

  /** Points an outside reference at a target record chosen by the user. Null clears the choice. */
  async overrideReference(sourceId: string, target: { id: string; label?: string } | null): Promise<void> {
    this.assertCanChange();
    const { phase } = await this.context.ledger.getRun();
    if (isUndoPhase(phase)) {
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
    await markReviewOutdated(this.context);
    await this.requireReview();
    const chosen: LedgerReference = target
      ? {
          ...reference,
          targetId: target.id,
          targetLabel: target.label,
          method: 'override',
          matchedBy: 'Chosen by you',
          state: 'resolved',
          candidateTargetIds: undefined,
        }
      : { ...reference, targetId: null, targetLabel: undefined, method: 'none', matchedBy: undefined, state: 'unresolved' };
    await this.context.ledger.putReferences([await createIdentityHider(this.buildReadOnlyContext())(chosen)]);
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

  private async assertSameCandidates(sourceIds: string[], expectedCandidates: DecisionOptions['expectedCandidates'] = {}) {
    const getKey = (targetIds: string[] = []) => targetIds.map(to15).sort().join();
    const rows = await this.context.ledger.getRecords(sourceIds);
    const isOutdated = sourceIds.some(
      (sourceId, i) => expectedCandidates[sourceId] && getKey(expectedCandidates[sourceId]) !== getKey(rows[i]?.candidateTargetIds),
    );
    if (isOutdated) {
      throw new Error('The possible matches changed in the meantime. Check them and choose again.');
    }
  }

  /** Settles records that are waiting for a decision (several possible matches, or an unknown outcome) */
  async decide(sourceIds: string[], decision: RecordDecision, { expectedCandidates }: DecisionOptions = {}): Promise<void> {
    await this.assertSameCandidates(sourceIds, expectedCandidates);
    await this.commitDecisions(sourceIds.map((sourceId) => ({ sourceId, decision })));
  }

  /**
   * Settles records that each have exactly one possible match by pointing them at it, which is what confirming the
   * record found for a lost request comes down to. The record a lost insert became is not updated: it has its values
   * already. Records with no or several possible matches are left as they are. Resolves to the number of records
   * that were settled.
   */
  async acceptSuggestedTargets(sourceIds: string[], { expectedCandidates }: DecisionOptions = {}): Promise<number> {
    await this.assertSameCandidates(sourceIds, expectedCandidates);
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

  /** Points each record at its own existing record, which is not updated. Either all of them are stored or none. */
  async linkRecords(matches: { sourceId: string; targetId: string }[], { expectedCandidates }: DecisionOptions = {}): Promise<void> {
    await this.assertSameCandidates(
      matches.map(({ sourceId }) => sourceId),
      expectedCandidates,
    );
    await this.commitDecisions(matches.map(({ sourceId, targetId }) => ({ sourceId, decision: { kind: 'link', targetId } })));
  }

  private async getHiddenSameId(sobject?: string): Promise<LedgerRecord[]> {
    const found: LedgerRecord[] = [];
    await this.context.ledger.iterateRecords({ sobject, states: ['needsDecision'] }, async (rows) => {
      found.push(
        ...rows.filter(
          (row) =>
            row.error?.code === TARGET_NOT_VISIBLE_CODE &&
            row.matchedBy === SAME_ID &&
            !isBoundByUpdate(row) &&
            canCreate(getObjectSettings(this.context.recipe, row.sobject).writeMode),
        ),
      );
    });
    // Some match keys leave the history out, but a record that was migrated before is still not one to insert again
    const rememberedIds = new Set<string>();
    for (const name of new Set(found.map((row) => row.sobject))) {
      const sourceIds = found.filter((row) => row.sobject === name).map(({ sourceId }) => sourceId);
      (await getRemembered(this.context, name, sourceIds)).forEach((entry, i) => entry && rememberedIds.add(sourceIds[i]));
    }
    return found.filter(({ sourceId }) => !rememberedIds.has(sourceId));
  }

  /**
   * How many records of each object wait only because a record with the same Id could exist without the user seeing it.
   * Unless the target is a sandbox made from the source, there is none.
   */
  async countHiddenSameId(): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    (await this.getHiddenSameId()).forEach(({ sobject }) => (counts[sobject] = (counts[sobject] ?? 0) + 1));
    return counts;
  }

  /** Inserts all of those with the next run. Resolves to how many there are. */
  async insertAllHiddenSameId(sobject: string): Promise<number> {
    const rows = await this.getHiddenSameId(sobject);
    await this.commitDecisions(rows.map(({ sourceId }) => ({ sourceId, decision: { kind: 'create' } })));
    return rows.length;
  }

  private async getSkippedBefore(): Promise<LedgerRecord[]> {
    const found: LedgerRecord[] = [];
    await this.context.ledger.iterateRecords({ states: ['skipped'] }, async (rows) => {
      found.push(...rows.filter(({ isSkippedBefore }) => isSkippedBefore));
    });
    return found;
  }

  /** How many records were skipped without asking, because the user skipped them in an earlier migration */
  async countSkippedBefore(): Promise<number> {
    return (await this.getSkippedBefore()).length;
  }

  /** Puts the question about those to the user after all. Resolves to how many there are. */
  async askSkippedAgain(): Promise<number> {
    this.assertCanChange();
    const { phase } = await this.context.ledger.getRun();
    if (isUndoPhase(phase)) {
      throw new Error('This migration was undone, so nothing more is written.');
    }
    const rows = await this.getSkippedBefore();
    if (rows.length) {
      await markReviewOutdated(this.context);
      await askSkippedAgain(this.context, rows);
    }
    return rows.length;
  }

  /** What the user decided in this migration and can still take back, and what was skipped without knowing whether it exists */
  async getOwnDecisions(maxRows = MAX_OWN_DECISIONS): Promise<OwnDecisions> {
    const { ledger } = this.context;
    const { phase, skippedOutcomes } = await ledger.getRun();
    const isUndoing = isUndoPhase(phase);
    // Any record can be one that may exist, so without those there is far less to read
    const states: RecordState[] | undefined = skippedOutcomes ? undefined : ['skipped', 'pending', 'failed', 'blocked'];
    const lost: LedgerRecord[] = [];
    const open: LedgerRecord[] = [];
    const counts = { lost: 0, open: 0, updates: 0 };
    await ledger.iterateRecords({ states }, async (rows) => {
      rows.forEach((row) => {
        const kind = isOutcomeLost(row) ? 'lost' : canChooseAgain(row, isUndoing) ? 'open' : null;
        if (kind) {
          const list = kind === 'lost' ? lost : open;
          counts[kind]++;
          counts.updates += kind === 'lost' && !hasLostInsert(row) ? 1 : 0;
          if (list.length < maxRows) {
            list.push(row);
          }
        }
      });
    });
    return {
      lost: { count: counts.lost, updates: counts.updates, rows: await this.getShownRecords(lost) },
      open: { count: counts.open, rows: await this.getShownRecords(open) },
    };
  }

  /**
   * Takes back what the user decided about these records, as long as nothing was written because of it, and asks again.
   * Once undo was started that is only possible for a lost insert that can be confirmed.
   */
  async chooseAgain(sourceIds: string[]): Promise<number> {
    this.assertCanChange();
    const { ledger } = this.context;
    const { phase } = await ledger.getRun();
    const isUndoing = isUndoPhase(phase);
    const rows = (await ledger.getRecords(sourceIds)).filter((row): row is LedgerRecord => !!row);
    if (!rows.length) {
      return 0;
    }
    if (rows.length !== sourceIds.length || !rows.every((row) => canChooseAgain(row, isUndoing))) {
      throw new Error(
        isUndoing
          ? 'This migration is being undone, so only a record that a lost request created can be decided about again.'
          : 'Some of these records were settled in the meantime. Reload the list and choose again.',
      );
    }
    await markReviewOutdated(this.context);
    await this.requireReview();
    // Before the records: a standing answer that stays behind would skip them in the next migration
    await rememberSkips(
      this.context,
      rows
        .filter(({ decision, decisionIsOutcome }) => decision?.kind === 'skip' && !decisionIsOutcome)
        .map((row) => ({ row, question: undefined, isTakenBack: true })),
    );
    await ledger.updateRecords(rows.map((row) => ({ sourceId: row.sourceId, patch: getAskedAgainPatch(row) })));
    await ledger.patchRun({
      skippedOutcomes: await countLostOutcomes(ledger),
      ...(phase === 'undone' ? { phase: 'undoing' as const } : {}),
    });
    return rows.length;
  }

  /** Stores decisions as a unit: when one of them cannot be right, none is stored and the reason is thrown */
  private async commitDecisions(requested: { sourceId: string; decision: RecordDecision }[]) {
    this.assertCanChange();
    if (!requested.length) {
      return;
    }
    const { ledger, recipe, targetDescribes } = this.context;
    const { phase } = await ledger.getRun();
    const isUndoing = isUndoPhase(phase);
    const decidableStates = isUndoing ? [...DECIDABLE_STATES, 'undoFailed'] : DECIDABLE_STATES;
    const rows = await ledger.getRecords(requested.map(({ sourceId }) => sourceId));
    // Modes that only link never update a match, so what is stored says what will happen
    const decisions = requested.map(({ sourceId, decision }, i) => {
      const writeMode = getObjectSettings(recipe, rows[i]?.sobject ?? '').writeMode;
      const isLink = decision.kind === 'target' && writeMode !== 'create' && !canUpdate(writeMode);
      const row = rows[i];
      // The record has the values that were sent already, so confirming it writes nothing
      const isConfirmedInsert = !!row && 'targetId' in decision && canConfirmInsert(row, decision.targetId);
      const stored =
        isLink || isConfirmedInsert ? { kind: 'link' as const, targetId: (decision as { targetId: string }).targetId } : decision;
      return { sourceId, decision: stored, isConfirmedInsert };
    });
    // Nothing is written any more. A record the migration did create is still its own, so undo can delete it.
    if (isUndoing && decisions.some(({ decision, isConfirmedInsert }) => decision.kind !== 'skip' && !isConfirmedInsert)) {
      throw new Error(
        'This migration is being undone, so a record can only be left as it is, or matched to the one a lost request created.',
      );
    }
    /** Target record -> the source record that updates it */
    const chosen = new Map<string, string>();
    decisions.forEach(({ sourceId, decision, isConfirmedInsert }, i) => {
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
      if (decision.kind === 'target' || (isConfirmedInsert && decision.kind === 'link')) {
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
    await markReviewOutdated(this.context);
    if (decisions.some(({ decision }) => decision.kind !== 'skip')) {
      await this.requireReview();
    }
    const confirmed = decisions.flatMap(({ decision, isConfirmedInsert }, i) =>
      isConfirmedInsert && decision.kind === 'link'
        ? [{ ...(rows[i] as LedgerRecord), state: 'created' as const, targetId: decision.targetId, isConfirmedInsert }]
        : [],
    );
    await rememberTargets(this.context, confirmed);
    const skipped = decisions.flatMap(({ decision }, i) => (decision.kind === 'skip' ? [rows[i] as LedgerRecord] : []));
    if (isUndoing) {
      await rememberLeft(
        this.context,
        skipped.filter(({ state }) => state === 'undoFailed'),
      );
    } else {
      // What became of a lost request is about this migration only
      const asked = skipped.filter((row) => row.state === 'needsDecision' && !mayHaveBeenWritten(row));
      await rememberSkips(
        this.context,
        asked.map((row) => ({ row, question: getQuestion(row, getObjectSettings(recipe, row.sobject)) })),
      ).catch((ex) => this.context.logger.warn('Skipped records could not be remembered', { message: String(ex) }));
    }
    await ledger.updateRecords(
      decisions.map(({ sourceId, decision, isConfirmedInsert }, i) => {
        const row = rows[i] as LedgerRecord;
        const { error, candidateTargetIds, candidateOrigins, matchedBy } = row;
        const isUncertain = mayHaveBeenWritten(row);
        const isLost = isUncertain && decision.kind === 'skip';
        // The reason stays with the record: it says what may still be in the target
        const lostPatch = isLost
          ? { skippedOutcome: isUndoing ? ('left' as const) : ('skipped' as const), error: getSkippedOutcomeError(row) }
          : { skippedOutcome: undefined };
        // One that was asked about again since is still about the lost request
        const question =
          isUncertain && row.state !== 'unknown' && row.question
            ? row.question
            : { error, candidateTargetIds, candidateOrigins, matchedBy };
        const isLostInsert = row.state === 'unknown' ? row.action === 'insert' : hasLostInsert(row);
        const lostInserts = row.lostInserts ?? (isLostInsert ? 1 : undefined);
        if (isUndoing && decision.kind === 'skip') {
          return {
            sourceId,
            patch: {
              decision,
              decisionIsOutcome: true,
              state: 'skipped',
              // Without a count the choice alone would say that it was sent
              lostInserts: lostInserts ?? 0,
              ...lostPatch,
              question: isLost ? question : undefined,
            },
          };
        }
        if (isConfirmedInsert && decision.kind === 'link') {
          return {
            sourceId,
            patch: {
              decision,
              decisionIsOutcome: true,
              isConfirmedInsert,
              lostInserts: Math.max((lostInserts ?? 1) - 1, 0),
              state: 'created',
              action: 'insert',
              targetId: decision.targetId,
              matchedBy: 'Confirmed by you after a lost response',
              error: undefined,
              batchId: undefined,
              question: undefined,
              skippedOutcome: undefined,
            },
          };
        }
        return {
          sourceId,
          patch: {
            decision,
            decisionPlan: getMatchPlanKey(getObjectSettings(recipe, row.sobject)),
            decisionIsOutcome: isUncertain,
            state: decision.kind === 'skip' ? 'skipped' : 'pending',
            error: undefined,
            batchId: undefined,
            question,
            lostInserts,
            ...lostPatch,
          },
        };
      }),
    );
    if (rows.some((row) => row && mayHaveBeenWritten(row))) {
      await recountLostOutcomes(ledger);
    }
    if (isUndoing) {
      if (confirmed.length && phase === 'undone') {
        await ledger.patchRun({ phase: 'undoing' });
      }
      await this.finishUndo();
      return;
    }
    await this.requeueBlockedBy(decisions.filter(({ decision }) => decision.kind !== 'skip').map(({ sourceId }) => sourceId));
  }

  /** An undo that only waited for the user to say what to leave alone is over once that is said */
  private async finishUndo() {
    const { ledger } = this.context;
    if (await ledger.countRecords({ states: NOT_UNDONE_STATES })) {
      return;
    }
    // Undo can have stopped before it put the old values of these back
    let isRestorable = false;
    await ledger.iterateRecords({ states: ['skipped'] }, async (rows) => {
      isRestorable ||= rows.some(isRestorableSkip);
    });
    if (!isRestorable) {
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

  /** `inFlight` is the number of records that were sent and have no result yet. They may be in the target already. */
  async summary() {
    const [run, records, references, sent] = await Promise.all([
      this.context.ledger.getRun(),
      this.context.ledger.summarize(),
      this.context.ledger.listReferenceObjects(),
      this.context.ledger.listBatches('sent'),
    ]);
    const inFlight = sent.filter(({ purpose }) => purpose !== 'undo').reduce((total, { sourceIds }) => total + sourceIds.length, 0);
    return { run, records, references, inFlight };
  }
}
