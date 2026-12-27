import type { DescribeGlobalSObjectResult, DescribeSObjectResult, Field } from '@jetstream/types';

export type SfRecord = Record<string, any>;

/* ------------------------------------------------------------------------------------------------------------------
 * Recipe: the definition of a migration. Holds no record data, so it can be saved, exported and re-run.
 * ---------------------------------------------------------------------------------------------------------------- */

export type ScopeVia =
  /** How root records are chosen. `ids` wins over `where`. */
  | { kind: 'root'; where?: string; ids?: string[]; orderBy?: string; limit?: number }
  /** A lookup field on the PARENT node's object that points at this node's object */
  | { kind: 'parent'; field: string }
  /** A lookup field on THIS node's object that points at the parent node's object */
  | { kind: 'child'; field: string; where?: string; orderBy?: string; limitPerParent?: number };

export interface ScopeNode {
  /** Stable id, unique in the recipe */
  id: string;
  sobject: string;
  via: ScopeVia;
  children: ScopeNode[];
}

export type WriteMode = 'create' | 'upsert' | 'update' | 'useExisting' | 'insertIfAbsent';

export type MatchKey =
  /** Field values identify the record. Lookup fields are compared after they are rewritten to target Ids. */
  | { kind: 'fields'; fields: string[] }
  /** The record has the same Id in the target (sandbox copies of one production org) */
  | { kind: 'sameId' }
  /** A previous migration between the same two orgs already copied this record */
  | { kind: 'previousRun' };

export type AmbiguousRule = 'ask' | 'mostRecentlyModified' | 'oldest' | 'createNew' | 'skip';

export interface MaskRule {
  field: string;
  kind: 'fakeEmail' | 'invalidEmail' | 'fakeName' | 'fakePhone' | 'scramble' | 'constant' | 'blank';
  value?: string;
}

export interface ObjectSettings {
  writeMode: WriteMode;
  /** Tried in order */
  matchKeys: MatchKey[];
  onAmbiguous: AmbiguousRule;
  fields: { mode: 'allExcept' | 'only'; names: string[] };
  /** source field -> target field */
  fieldMap: Record<string, string>;
  /** field -> source value -> target value */
  valueMap: Record<string, Record<string, string>>;
  /** target field -> value written to every record */
  constants: Record<string, unknown>;
  /** What an empty source value does to a record that is being updated */
  blanks: 'skip' | 'clear';
  /** Text fields whose contents are searched for record Ids, which are rewritten to target Ids */
  remapIdsInFields: string[];
  masks: MaskRule[];
}

export type ReferenceMethod = 'sameId' | 'match';
export type UnresolvedAction = 'empty' | 'block' | 'fixed' | 'keep';

/** How records that are referenced, but not migrated, are found in the target org */
export interface ReferencePolicy {
  /** `bringAlong` adds the referenced records to the migration instead of resolving them */
  mode: 'resolve' | 'bringAlong';
  methods: ReferenceMethod[];
  /** Fields compared by the `match` method. Empty means the engine's default for that object. */
  matchFields: string[];
  onUnresolved: UnresolvedAction;
  fixedTargetId?: string;
}

export interface UserPolicy {
  onUnresolved: 'runningUser' | 'fixed' | 'empty' | 'block';
  fixedTargetId?: string;
  /** A matched target user that is inactive cannot own records without a special permission */
  onInactive: 'treatAsUnresolved' | 'keep';
}

export interface RunOptions {
  batchSize: number;
  /** Passes with at least this many records use the Bulk API. 0 turns Bulk off. */
  bulkThreshold: number;
  bulkBatchSize: number;
  bulkSerial: boolean;
  /** Queries expected to return at least this many rows use Bulk query. 0 turns it off. */
  bulkQueryThreshold: number;
  allowDuplicates: boolean;
  runAssignmentRules: boolean;
  /** Stop after the first batch of the first object so the result can be checked before the rest is sent */
  canary: boolean;
  preserveAuditFields: boolean;
  /**
   * Write a record even when the in-scope record it was reached through was not written. Off by default: contacts of
   * an account that failed would otherwise arrive without an account.
   */
  writeOrphans: boolean;
  /** Replace the values of every email and phone field while the records are read */
  maskContactDetails: boolean;
  /** Hard stop for the number of records staged, set by the plan tier */
  maxRecords: number;
}

export interface MigrationRecipe {
  schemaVersion: 1;
  id: string;
  name: string;
  description?: string;
  roots: ScopeNode[];
  /** Keyed by sobject. Objects without an entry use the defaults. */
  objects: Record<string, Partial<ObjectSettings>>;
  /** Keyed by referenced sobject */
  references: Record<string, Partial<ReferencePolicy>>;
  users: UserPolicy;
  options: RunOptions;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Compiled plan: a pure function of the recipe and the describe results of both orgs
 * ---------------------------------------------------------------------------------------------------------------- */

export type FieldRole = 'value' | 'lookup' | 'user' | 'recordType';

export interface FieldPlan {
  source: string;
  target: string;
  label: string;
  type: Field['type'];
  role: FieldRole;
  referenceTo: string[];
  createable: boolean;
  updateable: boolean;
  /** The lookup can be left empty on insert and filled in by a later update */
  deferrable: boolean;
  /** The target rejects a record without a value */
  required: boolean;
  /** An update may set the field to empty */
  clearable: boolean;
  length: number;
}

/** A value the recipe writes to every record of an object, checked against the target */
export interface ConstantPlan {
  target: string;
  type: Field['type'];
  createable: boolean;
  updateable: boolean;
  value: string | number | boolean | null;
}

export interface DroppedField {
  field: string;
  label: string;
  reason: string;
}

export interface ObjectPlan {
  sobject: string;
  label: string;
  nameField: string | null;
  /** A condition every source query for this object must include (e.g. leave out converted leads) */
  sourceFilter?: string;
  settings: ObjectSettings;
  fields: FieldPlan[];
  /** Every field that could be copied, including the ones the user excluded */
  candidateFields: FieldPlan[];
  constants: ConstantPlan[];
  /** `settings.masks` plus the rules `maskContactDetails` adds */
  masks: MaskRule[];
  dropped: DroppedField[];
  /** Everything read from the source: copied fields plus what identifies records and reaches their parents */
  queryFields: string[];
  /** Lookups that point at another object in the migration (or this one) */
  dependsOn: {
    field: string;
    sobject: string;
    deferrable: boolean;
    /** Existing records are found by this lookup, so the records it points at have to be written first */
    isMatchKey?: boolean;
  }[];
  /**
   * Lookups through which records of this object came into scope. Empty when they can also be in scope on their own.
   * A record whose scoping parents were all not written is held back unless `writeOrphans` is set.
   */
  scopeLookups: string[];
}

export interface PlanProblem {
  severity: 'error' | 'warning';
  sobject?: string;
  field?: string;
  message: string;
}

/** Something known before writing that will make Salesforce reject records */
export interface PreflightIssue {
  kind: 'requiredMissing' | 'requiredBlank' | 'tooLong' | 'picklistValue' | 'policyIncomplete';
  sobject: string;
  field: string;
  label: string;
  message: string;
  /** Number of records affected, when it is known */
  count?: number;
  /** Source values the target does not accept, for `picklistValue` */
  values?: string[];
}

export interface CompiledPlan {
  /** Objects in the order they are written */
  order: string[];
  objects: Record<string, ObjectPlan>;
  problems: PlanProblem[];
  /** Three character Id prefix -> sobject, from the source org */
  keyPrefixes: Record<string, string>;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Ledger: one row per record moved, one per outside reference, one per batch sent
 * ---------------------------------------------------------------------------------------------------------------- */

export type RecordState =
  | 'pending' // staged, nothing decided
  | 'needsDecision' // several targets, or several sources for one target
  | 'unchanged' // matched and nothing to write
  | 'created'
  | 'updated'
  | 'linked' // matched and deliberately not written
  | 'skipped'
  | 'failed' // Salesforce rejected it
  | 'blocked' // a record it requires was not written
  | 'unknown' // sent, but the response was lost
  | 'undone'
  | 'undoFailed';

/** States the load passes pick up */
export const LOADABLE_STATES: RecordState[] = ['pending'];
/** States that give the record a usable target Id */
export const BOUND_STATES: RecordState[] = ['unchanged', 'created', 'updated', 'linked'];

export interface RecordError {
  code: string;
  message: string;
  fields?: string[];
}

export interface LedgerRecord {
  sourceId: string;
  sobject: string;
  /** Where the staged values are */
  chunk: number;
  row: number;
  name: string;
  state: RecordState;
  action: 'insert' | 'update' | 'link' | 'none';
  targetId: string | null;
  candidateTargetIds?: string[];
  matchedBy?: string;
  error?: RecordError;
  /** Source Id of the record or reference that stops this one from being written */
  blockedBy?: string;
  /** The target record an earlier migration had remembered for this record, put back when this one is undone */
  replacedTargetId?: string;
  /** Lookup fields (source names) left empty on insert, to be filled in by the patch pass */
  pendingPatch?: string[];
  /** Lookups that were left empty for good, with the reason */
  droppedLookups?: string[];
  patchError?: RecordError;
  attempts: number;
  batchId?: string;
  /** Where the target values from before each update are kept, oldest first, for undo */
  beforeImages?: string[];
  /** What the user chose for a record that could not be decided automatically */
  decision?: RecordDecision;
  /** The matching settings the decision was made under (`getMatchPlanKey`). Other settings make it void. */
  decisionPlan?: string;
  /** Set when the decision settles the outcome of a lost request, which no change of settings makes void */
  decisionIsOutcome?: boolean;
  /** The settings the record was written or compared with, as an index into `LedgerRun.writtenRecipes` */
  writtenWith?: number;
  /** Lookups filled in later under other settings than `writtenWith`: source field -> index into `writtenRecipes` */
  patchedWith?: Record<string, number>;
  /** The approval (`LedgerRun.approvalNumber`) the update of this record was counted against */
  countedInApproval?: number;
}

export type RecordDecision =
  /** Update this target record */
  | { kind: 'target'; targetId: string }
  /**
   * Use this target record as it is. Several source records may share one. For an insert whose response was lost it
   * means "this is the record it became": only the lookups the insert had to leave out are still filled in.
   */
  | { kind: 'link'; targetId: string }
  | { kind: 'create' }
  | { kind: 'skip' };

export type ReferenceState = 'resolved' | 'unresolved' | 'ambiguous' | 'inactive';

export interface LedgerReference {
  sourceId: string;
  sobject: string;
  /** What identifies the record in the source: name, username, developer name... */
  identity: Record<string, unknown>;
  targetId: string | null;
  targetLabel?: string;
  method: 'sameId' | 'match' | 'fixed' | 'override' | 'none';
  matchedBy?: string;
  state: ReferenceState;
  candidateTargetIds?: string[];
  usedBy: Record<string, number>; // "Sobject.Field" -> number of records
}

export interface BulkBatchRef {
  jobId: string;
  batchId: string;
}

export interface LedgerBatch {
  id: string;
  sobject: string;
  api: 'collections' | 'bulk';
  op: 'insert' | 'update' | 'delete';
  purpose: 'load' | 'patch' | 'undo';
  /** In the order the records were sent, because results come back by position */
  sourceIds: string[];
  state: 'sent' | 'settled';
  sentAt: number;
  settledAt?: number;
  /** Known before the batch is submitted, so a lost receipt can be looked up */
  bulkJobId?: string;
  bulk?: BulkBatchRef;
  /** Patch batches: the lookups of a record this batch does not fill in, which stay pending when it succeeds */
  keepPending?: Record<string, string[]>;
  /** The `before` staging chunk holding the target values from before this update, in the order of `sourceIds` */
  beforeChunk?: number;
}

export type RunPhase = 'new' | 'extracting' | 'extracted' | 'resolving' | 'resolved' | 'loading' | 'loaded' | 'undoing' | 'undone';
export type RunStatus = 'idle' | 'running' | 'paused' | 'failed' | 'done';

export interface ExtractCheckpoint {
  /** Scope node ids that are fully staged */
  nodesDone: string[];
  /** Scope node id -> number of Id chunks written for it */
  idChunks?: Record<string, number>;
  /** Number of `bringAlong` rounds that have completed */
  closureRounds: number;
  /** The fields that were read, per object. A field that is not listed cannot be copied without reading again. */
  readFields?: Record<string, string[]>;
  done: boolean;
}

export interface LedgerRun {
  id: string;
  name: string;
  recipe: MigrationRecipe;
  /** Goes up every time the recipe is saved, so a tab holding an older copy can tell before it starts a stage */
  recipeRevision?: number;
  sourceOrgId: string | null;
  targetOrgId: string | null;
  phase: RunPhase;
  status: RunStatus;
  extract: ExtractCheckpoint;
  /** Per object, per field: counts gathered while staging */
  stats: Record<string, ObjectStats>;
  message?: string;
  /** The `code` of the error that stopped a stage, next to `message` */
  messageCode?: string;
  /**
   * What will be written is no longer what the user approved: settings, a decision or a lookup changed after writing
   * started, or more records would be updated. Cleared by a load that comes with a new approval.
   */
  needsReview?: boolean;
  canaryDone?: boolean;
  /** Records that were written, but whose deferred lookup update was rejected and can be retried. Set when a load finishes. */
  lookupFailures?: number;
  /** What a finished load did to values the user may expect to be as in the source */
  outcome?: {
    ownersReplaced: number;
    lookupsEmpty: number;
    /** Lookups that were not written because the record was changed in the target meanwhile. A retry leaves them alone. */
    lookupConflicts?: number;
  };
  /** The matching settings of each object when it was last loaded, to notice that they changed */
  matchPlans?: Record<string, string>;
  /** The order objects were written in, so undo works even when the plan no longer compiles */
  writeOrder?: string[];
  /** Objects whose high share of failures already paused the run once */
  failurePauses?: string[];
  /** Updates per object the user approved on the review, counted from that approval on. Writing more pauses the run. */
  approvedUpdates?: Record<string, number>;
  /** Goes up with every approval, so updates made under an earlier one are not counted against it */
  approvalNumber?: number;
  /** Every version of the settings something was written with, so results can be compared with what was intended */
  writtenRecipes?: MigrationRecipe[];
  /** When each undo attempt changed records, on this device's clock. Changes in between are somebody else's. */
  undoAttempts?: { startedAt: number; endedAt: number }[];
  /** Server clock minus this device's clock, measured on the first record that was created */
  clockSkewMs?: number;
  createdAt: number;
  updatedAt: number;
  startedLoadAt?: number;
  finishedAt?: number;
}

export interface FieldStats {
  nonNull: number;
  maxLength: number;
  /** Distinct values of picklist fields, capped */
  values?: Record<string, number>;
}

export interface ObjectStats {
  staged: number;
  fields: Record<string, FieldStats>;
}

export interface LedgerFilter {
  sobject?: string;
  states?: RecordState[];
  chunk?: number;
  hasPendingPatch?: boolean;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Ports: everything the engine needs from the outside world
 * ---------------------------------------------------------------------------------------------------------------- */

export interface OrgInfo {
  orgId: string;
  userId: string;
  isSandbox: boolean;
  /** The part a sandbox appends to production usernames, when it can be worked out */
  sandboxName: string | null;
  instanceUrl: string;
  label: string;
}

export interface OrgLimits {
  dailyApiRequests?: { max: number; remaining: number };
  dailyBulkApiBatches?: { max: number; remaining: number };
  dataStorageMb?: { max: number; remaining: number };
}

export interface CollectionResult {
  id: string | null;
  success: boolean;
  errors: RecordError[];
}

export interface RunHeaders {
  allowDuplicates?: boolean;
  runAssignmentRules?: boolean;
}

export type BulkBatchState = 'queued' | 'inProgress' | 'completed' | 'failed' | 'notProcessed';

export interface QueryOptions {
  signal?: AbortSignal;
  /** Use Bulk query when the client supports it and the result is expected to be large */
  preferBulk?: boolean;
  /** Field name -> type, needed to turn Bulk query CSV text back into typed values */
  fieldTypes?: Record<string, string>;
}

export interface OrgClient {
  info(): Promise<OrgInfo>;
  describeGlobal(): Promise<DescribeGlobalSObjectResult[]>;
  describe(sobject: string): Promise<DescribeSObjectResult>;
  limits(): Promise<OrgLimits>;
  count(soql: string): Promise<number>;
  /** Pages through a query, handing each page to the callback. Never accumulates. */
  queryPages(soql: string, onPage: (records: SfRecord[]) => Promise<void>, options?: QueryOptions): Promise<void>;
  /** sObject Collections with allOrNone=false. Results are in the order of the records. */
  collections(
    op: 'insert' | 'update' | 'delete',
    sobject: string,
    records: SfRecord[],
    headers?: RunHeaders,
    signal?: AbortSignal,
  ): Promise<CollectionResult[]>;
  /** True when `queryPages` honours `preferBulk`, which decides whether counting a query first is worth a request */
  supportsBulkQuery?: boolean;
  /** Bulk API: open a job. Its Id is stored before anything is submitted to it. */
  bulkCreateJob?(op: 'insert' | 'update' | 'delete', sobject: string, options: { serial: boolean }): Promise<string>;
  /** Submit one batch and get a handle that can be polled again after a restart */
  bulkSubmit?(jobId: string, csv: string): Promise<BulkBatchRef>;
  /** The batches Salesforce has for a job, which is how a submission whose receipt was lost is found */
  bulkListBatches?(jobId: string): Promise<BulkBatchRef[]>;
  bulkPoll?(ref: BulkBatchRef): Promise<{ state: BulkBatchState; message?: string }>;
  /** Results in the order of the rows that were sent */
  bulkResults?(ref: BulkBatchRef): Promise<CollectionResult[]>;
  bulkCloseJob?(jobId: string): Promise<void>;
}

/**
 * `intended` and `after` mirror `before`: the values an update was about to write, stored before it was sent, and the
 * values read back once it was written. Undo and the recovery of lost responses use them to tell the run's own
 * changes from anyone else's.
 */
export type StagingArea = 'source' | 'before' | 'intended' | 'after' | 'ids';

export interface StagingStore {
  /** A chunk is written once and never changed */
  writeChunk(area: StagingArea, name: string, chunk: number, records: SfRecord[]): Promise<void>;
  readChunk(area: StagingArea, name: string, chunk: number): Promise<SfRecord[]>;
  listChunks(area: StagingArea, name: string): Promise<number[]>;
  deleteAll(): Promise<void>;
}

export interface Ledger {
  putRecords(rows: LedgerRecord[]): Promise<void>;
  /**
   * Stores staged records with the references they introduce and the counts that go with them, all or nothing. A read
   * that stops in between would otherwise continue with records whose owners and lookups were never registered.
   */
  commitStaged(rows: LedgerRecord[], references: LedgerReference[], patch: Partial<LedgerRun>): Promise<void>;
  getRecords(sourceIds: string[]): Promise<(LedgerRecord | undefined)[]>;
  updateRecords(changes: { sourceId: string; patch: Partial<LedgerRecord> }[]): Promise<void>;
  /** Pages are stable snapshots: rows changed by the callback are not visited twice */
  iterateRecords(filter: LedgerFilter, onPage: (rows: LedgerRecord[]) => Promise<void>, pageSize?: number): Promise<void>;
  countRecords(filter: LedgerFilter): Promise<number>;
  /** Number of records per object and state */
  summarize(): Promise<Record<string, Partial<Record<RecordState, number>>>>;

  putReferences(rows: LedgerReference[]): Promise<void>;
  getReferences(sourceIds: string[]): Promise<(LedgerReference | undefined)[]>;
  deleteReferences(sourceIds: string[]): Promise<void>;
  iterateReferences(
    filter: { sobject?: string; states?: ReferenceState[] },
    onPage: (rows: LedgerReference[]) => Promise<void>,
    pageSize?: number,
  ): Promise<void>;
  listReferenceObjects(): Promise<Record<string, Partial<Record<ReferenceState, number>>>>;

  putBatch(batch: LedgerBatch): Promise<void>;
  /**
   * Stores a batch together with the record changes that go with it, all or nothing. A batch that is `settled` while
   * its records are not (or the other way round) would be reconciled from the wrong starting point after a crash.
   */
  commitBatch(batch: LedgerBatch, changes: { sourceId: string; patch: Partial<LedgerRecord> }[]): Promise<void>;
  listBatches(state: LedgerBatch['state']): Promise<LedgerBatch[]>;

  getRun(): Promise<LedgerRun>;
  patchRun(patch: Partial<LedgerRun>): Promise<LedgerRun>;
}

/** Remembers which target record each source record became, across runs between the same two orgs */
export interface IdMapStore {
  get(sourceOrgId: string, targetOrgId: string, sourceIds: string[]): Promise<(string | undefined)[]>;
  put(sourceOrgId: string, targetOrgId: string, rows: { sourceId: string; targetId: string; sobject: string }[]): Promise<void>;
  /**
   * Changes only entries that still point at that target record: a later migration may have replaced them. They go
   * back to `previousTargetId`, or are removed without one.
   */
  remove(sourceOrgId: string, targetOrgId: string, entries: IdMapRemoval[]): Promise<void>;
}

export interface IdMapRemoval {
  sourceId: string;
  targetId: string;
  previousTargetId?: string;
}

/** How long the engine waits for things that cannot be observed. Tests shorten these. */
export interface EngineTiming {
  /** Salesforce ends a request after 10 minutes, so an insert that shows no records by then never ran */
  lostRequestMs: number;
  lostRequestPollMs: number;
  retryDelayMs: number;
  bulkPollMs: number;
  /** A Bulk API batch that is not done by then pauses the run instead of holding it */
  bulkTimeoutMs: number;
}

export interface EngineLogger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
}

export interface ProgressEvent {
  phase: RunPhase;
  step: string;
  sobject?: string;
  /** Records handled so far in this step, when it is countable */
  done?: number;
  total?: number;
  message?: string;
}

export type ProgressListener = (event: ProgressEvent) => void;

export class MigrationPausedError extends Error {
  constructor(message = 'The migration was paused') {
    super(message);
    this.name = 'MigrationPausedError';
  }
}

export class MigrationCompileError extends Error {
  constructor(public problems: PlanProblem[]) {
    super(problems.map(({ message }) => message).join('\n'));
    this.name = 'MigrationCompileError';
  }
}
