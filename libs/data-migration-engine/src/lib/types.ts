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
  length: number;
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
  /** `fields` plus the fields the user excluded: staged and counted, so one can be included again without a new read */
  stagedFields: FieldPlan[];
  dropped: DroppedField[];
  /** Everything read from the source: copied fields plus what identifies records and reaches their parents */
  queryFields: string[];
  /** Lookups that point at another object in the migration (or this one) */
  dependsOn: { field: string; sobject: string; deferrable: boolean }[];
}

export interface PlanProblem {
  severity: 'error' | 'warning';
  sobject?: string;
  field?: string;
  message: string;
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
}

export type RecordDecision = { kind: 'target'; targetId: string } | { kind: 'create' } | { kind: 'skip' };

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
  bulk?: BulkBatchRef;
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
  canaryDone?: boolean;
  /** Records that were written, but whose deferred lookup update Salesforce rejected. Set when a load finishes. */
  lookupFailures?: number;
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
  /** Bulk API: submit one batch and get a handle that can be polled again after a restart */
  bulkSubmit?(
    op: 'insert' | 'update' | 'delete',
    sobject: string,
    csv: string,
    options: { serial: boolean; jobId?: string },
  ): Promise<BulkBatchRef>;
  bulkPoll?(ref: BulkBatchRef): Promise<{ state: BulkBatchState; message?: string }>;
  /** Results in the order of the rows that were sent */
  bulkResults?(ref: BulkBatchRef): Promise<CollectionResult[]>;
  bulkCloseJob?(jobId: string): Promise<void>;
}

/** `after` mirrors `before`: the values read back from the target once an update was written, used by undo to spot later edits */
export type StagingArea = 'source' | 'before' | 'after' | 'ids';

export interface StagingStore {
  /** A chunk is written once and never changed */
  writeChunk(area: StagingArea, name: string, chunk: number, records: SfRecord[]): Promise<void>;
  readChunk(area: StagingArea, name: string, chunk: number): Promise<SfRecord[]>;
  listChunks(area: StagingArea, name: string): Promise<number[]>;
  deleteAll(): Promise<void>;
}

export interface Ledger {
  putRecords(rows: LedgerRecord[]): Promise<void>;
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
