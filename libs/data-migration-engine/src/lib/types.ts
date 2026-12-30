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
  /** `writtenOnly` leaves out records an earlier migration matched but never wrote, which are not its own to change */
  | { kind: 'previousRun'; writtenOnly?: boolean };

export type AmbiguousRule = 'ask' | 'mostRecentlyModified' | 'oldest' | 'createNew' | 'skip';

export type MaskKind = 'fakeEmail' | 'invalidEmail' | 'fakeName' | 'fakePhone' | 'scramble' | 'constant' | 'blank';

export interface MaskRule {
  field: string;
  /** `none` leaves a field as it is that `maskContactDetails` would mask */
  kind: MaskKind | 'none';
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
  /**
   * Stop after the first batch of the first object so the result can be checked before the rest is sent. Not set until
   * someone chooses: then the number of records decides (`pausesAfterFirstBatch`).
   */
  canary?: boolean;
  preserveAuditFields: boolean;
  /**
   * Write a record even when the in-scope record it was reached through was not written. Off by default: contacts of
   * an account that failed would otherwise arrive without an account.
   */
  writeOrphans: boolean;
  /** Replace the values of every email and phone field while the records are read. Not set until someone chooses. */
  maskContactDetails?: boolean;
  /** Hard stop for the number of records staged, set by the plan tier */
  maxRecords: number;
}

/** What should happen in the target: insert a copy of everything, or update the records that exist and insert the rest */
export type TargetAction = 'create' | 'refresh';

/** What was filled in for the user from what the two orgs are. It is worked out again when the recipe is used for others. */
export interface RecipeSetup {
  /** The answer for every object without an action of its own */
  action?: TargetAction;
  /** Nobody chose the action: it was proposed for these two orgs */
  isProposedAction?: boolean;
  /** Records can have the same Id in the two orgs, by proof or by the user's word. Also for objects that are added later. */
  useSameId?: boolean;
  /** Records of a package are in the target under their own Id, but not surely because it was copied from the source */
  offersSameId?: boolean;
  /** Object -> the action and match keys it was given. Other settings by now were chosen by the user. */
  filledIn?: Record<string, string>;
  /** Object -> an action the user chose, with the match keys that were filled in for it. Says so in the same way. */
  filledInKeys?: Record<string, string>;
  /** Object -> match keys the user chose, with the action that was filled in for them. Says so in the same way. */
  filledInActions?: Record<string, string>;
  /** `maskContactDetails` was set by default, not by the user */
  isDefaultMasking?: boolean;
  /** Required parents the user took out of the selection, by the id their node would have, so they are not added again */
  declinedParents?: string[];
  /** Objects that are only selected as the required parent of others, so a refresh does not overwrite them */
  requiredParents?: string[];
  /** The target of a saved recipe or a package, which its fixed records are in. A migration knows its target itself. */
  targetOrgId?: string;
  /** Object -> field -> a record it was always set to, left out because it is in another org. The user settles these. */
  droppedConstants?: Record<string, Record<string, string>>;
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
  setup?: RecipeSetup;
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
  /** Why the field is read and kept on the device although it is not copied */
  stillRead?: string;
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
  /**
   * Fields that repeat other fields (the full name of a person), with the fields they are put together from on this
   * device. Set when one of those is masked or left out, which the value from the source org would give away.
   */
  composedFields: Record<string, string[]>;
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
  /**
   * `MATCH_KEY_MISSING` only stops the review and what follows. Reading does not depend on how records are matched.
   * `SELECTION` is about how records are selected, which the settings of the object cannot change.
   */
  code?: 'MATCH_KEY_MISSING' | 'SELECTION';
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

export interface CandidateOrigin {
  /** An earlier migration wrote this record */
  isFromHistory: boolean;
  /** An earlier migration wrote it, but for another source record */
  isWrittenForOther?: boolean;
  /** What it was matched on, e.g. the field names */
  matchedBy: string;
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
  /** How each candidate was found, for a `HISTORY_CONFLICT`: the user chooses between the two. Not kept up for other errors. */
  candidateOrigins?: Record<string, CandidateOrigin>;
  /** The candidates of a lost insert that were created while that request ran. Only those can be confirmed as its own. */
  insertedCandidateIds?: string[];
  /**
   * How many requests to insert the record got no answer and were not matched to what they created by `isConfirmedInsert`.
   * Each of them may have left a record in the target, whatever became of this one since.
   */
  lostInserts?: number;
  /** The user confirmed that a lost insert created the record in `targetId`, so it is treated and undone as created */
  isConfirmedInsert?: boolean;
  /** Somebody changed the record after the run inserted it, found before the run filled in its lookups. Undo keeps it. */
  editedAfterInsert?: RecordError;
  matchedBy?: string;
  error?: RecordError;
  /** Source Id of the record or reference that stops this one from being written */
  blockedBy?: string;
  /** The target record an earlier migration had remembered for this record, put back when this one is undone */
  replacedTargetId?: string;
  /** `IdMapEntry.isWritten` of that record. Only in runs from before writes were logged, like the next one. */
  replacedIsWritten?: boolean;
  /** `IdMapEntry.isLinked` of that record */
  replacedIsLinked?: boolean;
  /**
   * Who saved the target record last before this run, when nobody but this run saved it since. Kept before undo puts the
   * record back, because afterwards an edit in between can no longer be seen.
   */
  savedBefore?: Pick<RestoredState, 'lastModifiedDate' | 'lastModifiedById'>;
  /** Only in runs from before writes were logged: the first to write the record that is remembered for this one */
  isFirstWrite?: boolean;
  /** The Id was typed into a package by hand, so it may mean another record in the next package and is not remembered */
  hasTypedId?: boolean;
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
  /** What the user was asked when the decision was made, to ask it again */
  question?: Pick<LedgerRecord, 'error' | 'candidateTargetIds' | 'candidateOrigins' | 'matchedBy'>;
  /**
   * The user skipped the record without knowing what its lost request did, so it may be in the target. `left` ones were
   * decided about while undoing, so undo does not touch them either.
   */
  skippedOutcome?: 'skipped' | 'left';
  /**
   * Set when the user said that the record is new, after no earlier migration turned out to know it: the matching
   * settings that was said under (`getMatchPlanKey`). With other settings the user is asked again.
   */
  confirmedNewPlan?: string;
  /** Skipped without asking, because the user skipped it in an earlier migration when asked the same */
  isSkippedBefore?: boolean;
  /** The settings the record was written or compared with, as an index into `LedgerRun.writtenRecipes` */
  writtenWith?: number;
  /** Lookups filled in later under other settings than `writtenWith`: source field -> index into `writtenRecipes` */
  patchedWith?: Record<string, number>;
  /** What the last review that looked at this record said would happen to it */
  review?: RecordReview;
}

/** What a review says a load will do with a record */
export type ReviewedAction = 'insert' | 'update' | 'unchanged' | 'link' | 'skip' | 'blocked' | 'needsDecision';

/** What was reviewed for one record. Holds hashes, not values: there is one of these for every record of the run. */
export interface RecordReview {
  /** The review (`RunReview.id`) it belongs to */
  id: number;
  action: ReviewedAction;
  /** The existing record that is updated or linked to */
  targetId?: string;
  /** One key of a fixed length per change: field, old value and new value (`getChangeKey`), lookups set later included */
  changeKeys?: string;
  /** For an insert: the target record an earlier migration was known to have made of this one by then */
  rememberedId?: string;
}

export interface RunReview {
  /** Goes up with every review */
  id: number;
  /** Only a `ready` review can be approved. It is `outdated` once something it was based on changed or it was used. */
  state: 'running' | 'ready' | 'outdated';
  /** The settings it was made with (`getReviewSettingsKey`) */
  settingsKey: string;
  /** Records it would insert or update. Set once it is ready. */
  writes?: number;
}

/** A record that would not be written the way it was reviewed */
export interface DriftedRecord {
  sourceId: string;
  name: string;
  /** Null when the review did not look at the record */
  reviewed: { action: ReviewedAction; targetId: string | null } | null;
  now: {
    action: ReviewedAction;
    targetId: string | null;
    /** The changes that were not reviewed */
    changes: { field: string; from: string | null; to: string | null }[];
    /** Another migration wrote the record since, as `targetId`. Inserting it would make a duplicate. */
    isMigratedAlready?: boolean;
  };
}

/** Why a load stopped to be reviewed again. Nothing in it was written. */
export interface ReviewDrift {
  sobject: string;
  /** Records found by the time it stopped. There can be more, because the load does not look any further. */
  count: number;
  /** The first of them */
  records: DriftedRecord[];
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
  /** Part of the identity is masked. It was only held in memory while the target record was looked for. */
  identityHidden?: boolean;
  targetId: string | null;
  targetLabel?: string;
  method: 'sameId' | 'match' | 'fixed' | 'override' | 'none';
  matchedBy?: string;
  state: ReferenceState;
  candidateTargetIds?: string[];
  usedBy: Record<string, number>; // "Sobject.Field" -> number of records
}

/** A time on the clock of the target org. Only `server-clock.ts` makes one, so a time of this device is not mistaken for it. */
export type ServerMs = number & { readonly __clock: 'server' };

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
  /** By this device, to show and to sort by. Never compared with a date from Salesforce. */
  sentAt: number;
  settledAt?: number;
  /** When it was sent and settled on the org's clock. Left out when that was not known. */
  sentAtServerMs?: ServerMs;
  settledAtServerMs?: ServerMs;
  /**
   * For an insert that was sent without knowing the time in the org: the last record the running user had created by then,
   * null without any. What this request created comes after it.
   */
  newestBefore?: { id: string; createdDate: string } | null;
  /** When Salesforce was done with it, if that is known. It can be settled days later. */
  completedAtServerMs?: ServerMs;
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
  /** What was done to the values before they were stored, per object. Missing for runs read by an earlier version. */
  masked?: Record<string, StoredMasks>;
  /** Stored records that are being rewritten. Still there after an interruption, and finished before anything else. */
  rewrites?: StagedRewrite[];
  /** Scope node id -> the selected record Ids that were not found. Missing when all were, and for an earlier version. */
  missingIds?: Record<string, MissingIds>;
  /** When reading started. For records taken over from an earlier version of the migration, when that one was read. */
  readAt?: number;
  /** The source org user the records were read as, because another one may see other records */
  readBy?: string;
  /** Object -> records taken over from the version of the migration before its selection was edited */
  reused?: Record<string, number>;
  done: boolean;
}

export interface MissingIds {
  sobject: string;
  /** How many Ids were selected */
  selected: number;
  missing: number;
  /** The first few that were not found */
  first: string[];
}

export type StoredMasks = Pick<ObjectPlan, 'masks' | 'composedFields'>;

/** Masks still to be applied to stored records */
export interface PendingMasks extends StoredMasks {
  /** Fields with a mask that is only repeated where the value is put together again. Any other value has it already. */
  appliedBefore?: string[];
}

/** A change of the values that are stored for one object: fields excluded or masked after they were read */
export interface StagedRewrite extends PendingMasks {
  sobject: string;
  removedFields: string[];
  /** Chunks from this number on hold rewritten records */
  firstNewChunk: number;
}

export interface PackageObjectHistory {
  /** Records an earlier migration inserted or updated in the same target org, and that still exist there */
  matched: number;
  /** Records an earlier migration only linked to an existing record */
  linked?: number;
  /** Rows added by hand, which are not remembered because their Ids are made up */
  unrecognized: number;
  /** The action the counts were last applied to. Another one by now was chosen by the user and is left alone. */
  action?: string;
}

/** Where a run that is about to be replaced by another one is stored */
export interface PreviousRun {
  ledger: Ledger;
  staging: StagingStore;
}

export type LostChoiceReason =
  | 'notSelected'
  | 'nowMigrated'
  | 'sourceOrgChanged'
  | 'targetOrgChanged'
  | 'matchSettingsChanged'
  | 'targetGone';

/** Something the user chose before the selection was edited that does not apply to the new one */
export interface LostChoice {
  /** A target record for a lookup, a decision about a record, or the record used for every lookup without a match */
  kind: 'lookup' | 'decision' | 'fixed';
  sobject: string;
  sourceId?: string;
  /** Of the source record, or its Id when the name is masked. For `fixed` the field that was given a record, or empty for the lookups to the object. */
  name: string;
  decision?: RecordDecision['kind'];
  targetId?: string;
  targetLabel?: string;
  reason: LostChoiceReason;
}

/** What became of the records and the choices of the migration that was replaced */
export interface CarriedOver {
  /** The replaced migration was not there any more, so nothing is known about the choices made in it */
  isPreviousMissing?: boolean;
  /** Lookups and records whose target record or decision was kept */
  kept: number;
  lostCount: number;
  /**
   * Object whose records were reused -> number of its records that others look up to, that are not migrated, and that
   * the replaced migration did not know of. They may have been created since.
   */
  unknownReferences?: Record<string, number>;
  /** The first of the lost ones */
  lost: LostChoice[];
}

export interface LedgerRun {
  id: string;
  name: string;
  recipe: MigrationRecipe;
  /** Goes up every time the recipe is saved, so a tab holding an older copy can tell before it starts a stage */
  recipeRevision?: number;
  /** For a package that does not say where it came from, a key made from the package (`getPackageHistoryKey`) */
  sourceOrgId: string | null;
  targetOrgId: string | null;
  /** Per object, what was remembered of the records of a package when it was opened or last reviewed */
  packageHistory?: Record<string, PackageObjectHistory>;
  /**
   * The migration whose selection was edited to make this one. It is needed until `carriedOver` is set.
   * `readsAgain` keeps its choices, but none of its records.
   */
  replaces?: { runId: string; readsAgain?: boolean };
  carriedOver?: CarriedOver;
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
   * started, or a record would be written another way than reviewed. Cleared by a load that comes with a new approval.
   */
  needsReview?: boolean;
  canaryDone?: boolean;
  /** Records that were written, but whose deferred lookup update was rejected and can be retried. Set when a load finishes. */
  lookupFailures?: number;
  /** Records with a lost response that may be in the target, without the `unknown` ones (`isOutcomeLost`) */
  skippedOutcomes?: number;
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
  /** The last review that was started */
  review?: RunReview;
  /** The review the user approved. Only what it showed is written. */
  approvedReview?: number;
  /** The records that stopped the load because they are no longer as reviewed */
  reviewDrift?: ReviewDrift;
  /** Set by runs of an earlier version, which approved a number of updates. Those have to be reviewed again. */
  approvedUpdates?: Record<string, number>;
  /** Every version of the settings something was written with, so results can be compared with what was intended */
  writtenRecipes?: MigrationRecipe[];
  /** When each undo attempt changed records. Changes in between are somebody else's. */
  undoWindows?: { startedAtServerMs: ServerMs; endedAtServerMs: ServerMs }[];
  /** Something this run wrote could not be added to the history, which is tried again */
  isHistoryIncomplete?: boolean;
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
  /** From the org itself, true for scratch orgs as well. Null when the org did not say. */
  isSandbox: boolean | null;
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

export interface BulkBatchStatus {
  state: BulkBatchState;
  message?: string;
  /** Records Salesforce got to, saved or not. A batch that failed can have saved some of them. Undefined when it is not known. */
  processed?: number;
  /** When the batch was over */
  completedAtServerMs?: ServerMs;
}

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
  /** What time it is in the org, within a second or so. Undefined when it did not say. */
  serverTime?(): Promise<ServerMs | undefined>;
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
  bulkPoll?(ref: BulkBatchRef): Promise<BulkBatchStatus>;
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
  /** A chunk is written once and never changed. Other values go into a new chunk, and the old one is deleted. */
  writeChunk(area: StagingArea, name: string, chunk: number, records: SfRecord[]): Promise<void>;
  readChunk(area: StagingArea, name: string, chunk: number): Promise<SfRecord[]>;
  listChunks(area: StagingArea, name: string): Promise<number[]>;
  /** Does nothing when the chunk is not there */
  deleteChunk(area: StagingArea, name: string, chunk: number): Promise<void>;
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

/**
 * Remembers which target record each source record became, across runs between the same two orgs, and what each run did
 * with the target records. See `write-log.ts`.
 */
export interface IdMapStore {
  get(sourceOrgId: string, targetOrgId: string, sourceIds: string[]): Promise<(string | undefined)[]>;
  getEntries(sourceOrgId: string, targetOrgId: string, sourceIds: string[]): Promise<(IdMapEntry | undefined)[]>;
  /**
   * The other way round: every source record that became one of these target records, which can be several for one. Also
   * the ones it was written for that became another record since.
   */
  getSources(sourceOrgId: string, targetOrgId: string, targetIds: string[]): Promise<(IdMapEntry & { sourceId: string })[]>;
  /** Everything these source records became, in any run */
  getHistory(sourceOrgId: string, targetOrgId: string, sourceIds: string[]): Promise<LoggedWrite[]>;
  /** What was done with these target records, whatever org the records came from. A run that was deleted has no Id. */
  getWrites(targetOrgId: string, targetIds: string[]): Promise<LoggedWrite[]>;
  /** What all other runs inserted or updated in an org since then. Includes writes of which the time is not known. */
  getWritesOfOthers(targetOrgId: string, runId: string, since: ServerMs | undefined): Promise<LoggedWrite[]>;
  /** With `run`, what it did is logged in the same step */
  put(sourceOrgId: string, targetOrgId: string, rows: IdMapPut[], run?: IdMapRun): Promise<void>;
  /**
   * Takes back what a run did. Changes only entries that still point at that target record: a later migration may have
   * replaced them.
   */
  remove(sourceOrgId: string, targetOrgId: string, entries: IdMapRemoval[], runId?: string): Promise<void>;
}

export interface IdMapEntry {
  targetId: string;
  /** A migration inserted or updated the record. Otherwise it was only matched. Undefined when that is not known. */
  isWritten?: boolean;
  /** The user chose to only link to the record, so it is not written for this source record */
  isLinked?: boolean;
  /** The user chose this record, or chose to insert it, so another record that is found does not count */
  isChosen?: boolean;
}

/** The run that writes the history */
export interface IdMapRun {
  id: string;
  name: string;
  serverMs?: ServerMs;
}

/**
 * `matched` and `linked` changed nothing in the target. `unknown` is from before that was kept. `skipped` is an answer of
 * the user and has no target record.
 */
export type LoggedKind = 'inserted' | 'updated' | 'linked' | 'matched' | 'unknown' | 'skipped';

export interface IdMapPut extends IdMapEntry {
  /** Empty when the Id means nothing outside this run, and only the write itself is logged */
  sourceId: string;
  sobject: string;
  kind?: LoggedKind;
  /** `LoggedWrite.question` for a `skipped` record. Without one, an earlier answer is forgotten. */
  question?: string;
  /** For a `skipped` record without a question: this run takes its own answer back, and the one from before counts again */
  isTakenBack?: boolean;
  /** Logged some time after it was written, so another migration may have written the record since */
  isLate?: boolean;
  /** For a late one, when it was written. Undefined when that is not known. */
  writtenAtServerMs?: ServerMs;
  /** For a late one, the record its entry was about to replace */
  replacedTargetId?: string;
  /** See `LoggedWrite` */
  replacedIds?: string[];
}

export interface LoggedWrite {
  sourceId: string;
  targetId: string;
  sobject: string;
  /** Empty for a run that is no longer on this device, or that is not known */
  runId: string;
  runName?: string;
  kind: LoggedKind;
  /** Higher than that of everything done before with either of the two records. No clock is needed to compare them. */
  order: number;
  writtenAtServerMs?: ServerMs;
  /** When the run wrote it more than once */
  lastWrittenAtServerMs?: ServerMs;
  isChosen?: boolean;
  /** An undone run chose this record for the source record, which is how this run found it */
  wasChosen?: boolean;
  /** Records (15 characters) the lookups pointed at before the run changed them. Undo points them back. */
  replacedIds?: string[];
  restored?: RestoredState;
  /** When other runs wrote the target record that were undone since */
  undoneWrites?: { fromServerMs: ServerMs; toServerMs: ServerMs }[];
  /** The user left the record as it is when the run was undone, so that run can not take its change back any more */
  isLeft?: boolean;
  /** What a `skipped` record was asked (`getQuestion`). The same question gets the same answer. */
  question?: string;
  /** What a `skipped` record took the place of, in case the user takes the answer back */
  replaced?: {
    skip?: LoggedWrite;
    /** The target record that was chosen for it, and the runs that logged that */
    chosen?: { targetId: string; runIds: string[] };
  };
}

/** A later run was undone, which put the target record back to how it was before that run */
export interface RestoredState {
  /** When that was. A record that was saved at another time was changed since. */
  fromServerMs: ServerMs;
  toServerMs: ServerMs;
  /** Who saved the record last, and when, before the run that was undone */
  lastModifiedDate: string;
  lastModifiedById: string;
}

export interface IdMapRemoval {
  sourceId: string;
  targetId: string;
  /** What the source record goes back to */
  previousTargetId?: string;
  /** Only used when the log does not know the previous record */
  previousIsWritten?: boolean;
  previousIsLinked?: boolean;
  /** The target record is still there. Without a previous record it stays the match. Otherwise the entry is removed. */
  stays?: boolean;
  /** `LedgerRecord.isFirstWrite` */
  isFirstWrite?: boolean;
  restored?: RestoredState;
  /** Nothing is taken back: the user left the record as it is */
  isLeft?: boolean;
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
