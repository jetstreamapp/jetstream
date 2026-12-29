import type { EngineContext } from './context';
import { checkpoint, getDescribe } from './context';
import type { NodeState } from './extract';
import { createLostChoiceHider } from './lost-choices';
import { maskRecord } from './mask';
import { getNameField } from './plan';
import { flattenScope, getMatchPlanKey, getObjectSettings } from './recipe';
import { createIdentityHider, findLostOverrides } from './resolve';
import { cleanWhere, getLimitOrder, looksLikeId, to15, to18 } from './soql';
import { getPendingMasks } from './stored-fields';
import type {
  CarriedOver,
  LedgerRecord,
  LedgerReference,
  LedgerRun,
  LostChoice,
  LostChoiceReason,
  ObjectPlan,
  PendingMasks,
  PreviousRun,
  ScopeNode,
  SfRecord,
  StagingStore,
} from './types';
import { canSeeEveryRecord } from './visibility';

const MAX_LOST_LISTED = 200;
const NO_MASKS: PendingMasks = { masks: [], composedFields: {} };

/** What the previous migration stored cannot be read. Everything can still be read from the source org again. */
export class PreviousDamagedError extends Error {
  /** Stored on the run, so the screen can offer to read everything again */
  readonly code = 'PREVIOUS_DAMAGED';

  constructor() {
    super('The records of the previous version of this migration are damaged.');
    this.name = 'PreviousDamagedError';
  }
}

type OnRecords = (records: SfRecord[]) => Promise<void>;

const isSameOrg = (orgId: string | null | undefined, otherOrgId: string | null | undefined) =>
  !!orgId && !!otherOrgId && to15(orgId) === to15(otherOrgId);

/** What decides which records a node reaches from its parent. An order only does when there is a limit. */
function getViaKey({ via }: ScopeNode): unknown[] {
  if (via.kind === 'parent') {
    return ['parent', via.field];
  }
  if (via.kind === 'root' && via.ids?.length) {
    return ['ids', Array.from(new Set(via.ids.map(to18))).sort()];
  }
  const limit = (via.kind === 'root' ? via.limit : via.limitPerParent) ?? null;
  return [via.kind, via.kind === 'child' ? via.field : null, cleanWhere(via.where), limit, limit ? getLimitOrder(via.orderBy) : null];
}

/** Node id -> a key that is the same for nodes that are defined the same way, all the way up to the starting object */
function getNodeKeys(roots: ScopeNode[]): Map<string, string> {
  const keys = new Map<string, string>();
  flattenScope(roots).forEach(({ node, parent }) => {
    keys.set(node.id, JSON.stringify([parent ? keys.get(parent.id) : null, node.sobject, getViaKey(node)]));
  });
  return keys;
}

/** The node's records are found by a query on their values, rather than by Ids that are known */
const isQueried = ({ via }: ScopeNode) => via.kind === 'child' || (via.kind === 'root' && !via.ids?.length);

/**
 * Whether stored records can become what reading them now would store: every field was read, and nothing in them was
 * masked, or put together from other fields, in a way that is no longer wanted. The original value is not there.
 */
function canReuseStoredValues({ sobject, queryFields, masks, composedFields }: ObjectPlan, { extract }: LedgerRun): boolean {
  const readFields = extract.readFields?.[sobject];
  const stored = extract.masked?.[sobject];
  if (!readFields || !stored || extract.rewrites?.some((rewrite) => rewrite.sobject === sobject)) {
    return false;
  }
  return (
    queryFields.every((field) => readFields.includes(field)) &&
    Object.keys(stored.composedFields).every((field) => !queryFields.includes(field) || !!composedFields[field]) &&
    stored.masks
      .filter(({ field }) => queryFields.includes(field))
      .every(({ field, kind, value }) =>
        masks.some((rule) => rule.field === field && rule.kind === kind && (rule.value ?? '') === (value ?? '')),
      )
  );
}

async function readNodeIds(staging: StagingStore, { name, idChunks }: NodeState, onIds: (ids: string[]) => Promise<void> | void) {
  for (let chunk = 0; chunk < idChunks; chunk++) {
    const [{ ids }] = await staging.readChunk('ids', name, chunk);
    await onIds(ids);
  }
}

/**
 * The records of the migration that is being replaced, for the parts of the selection that did not change. All records
 * of an object are of the same moment as far as possible: once one of the queries for it changed, all of it is read
 * again. Otherwise a record found by two of them could be kept with a lookup from before it was moved.
 */
export class PreviousRead {
  private chunks = new Map<string, Set<number>>();

  private constructor(
    private context: EngineContext,
    private previous: PreviousRun,
    /** When the oldest of its records were read */
    readonly readAt: number,
    private nodeKeys: Map<string, string>,
    /** Key -> what the previous migration found for a node that is defined the same way */
    private nodes: Map<string, NodeState>,
    /** Object -> the masks its stored records do not have yet */
    private objects: Map<string, PendingMasks>,
  ) {}

  /** Null when nothing can be reused: another org, another user, or a migration of an earlier version */
  static async open(context: EngineContext, previous: PreviousRun): Promise<PreviousRead | null> {
    const run = await previous.ledger.getRun();
    const { nodesDone, idChunks = {}, readAt, readBy } = run.extract;
    if (!isSameOrg(run.sourceOrgId, context.sourceOrgId) || !readAt || !readBy || readBy !== context.sourceInfo?.userId) {
      return null;
    }
    const nodes = new Map<string, NodeState>();
    const previousKeys = getNodeKeys(run.recipe.roots);
    flattenScope(run.recipe.roots).forEach(({ node }, i) => {
      if (nodesDone.includes(node.id) && idChunks[node.id] !== undefined) {
        nodes.set(previousKeys.get(node.id) as string, { name: `node-${i}`, idChunks: idChunks[node.id] });
      }
    });
    const { recipe, plan } = context;
    const nodeKeys = getNodeKeys(recipe.roots);
    const changedObjects = new Set(
      flattenScope(recipe.roots)
        .filter(({ node }) => isQueried(node) && !nodes.has(nodeKeys.get(node.id) as string))
        .map(({ node }) => node.sobject),
    );
    const objects = new Map<string, PendingMasks>();
    plan.order
      .filter((sobject) => !changedObjects.has(sobject) && canReuseStoredValues(plan.objects[sobject], run))
      .forEach((sobject) => objects.set(sobject, getPendingMasks(plan.objects[sobject], run.extract.masked?.[sobject]) ?? NO_MASKS));
    return new PreviousRead(context, previous, readAt, nodeKeys, nodes, objects);
  }

  /** The rows of the records whose values are stored. Undefined for the other Ids. */
  private async findRows(sobject: string, ids: string[]): Promise<(LedgerRecord | undefined)[]> {
    const chunks = this.chunks.get(sobject) ?? new Set(await this.previous.staging.listChunks('source', sobject));
    this.chunks.set(sobject, chunks);
    const rows = await this.previous.ledger.getRecords(ids);
    return rows.map((row) => (row?.sobject === sobject && chunks.has(row.chunk) ? row : undefined));
  }

  /** Hands over stored records the way they would have been stored with the settings there are now */
  private async readRows(sobject: string, rows: LedgerRecord[], onRecords: OnRecords) {
    const { queryFields } = this.context.plan.objects[sobject];
    const pending = this.objects.get(sobject) ?? NO_MASKS;
    const byChunk = new Map<number, LedgerRecord[]>();
    rows.forEach((row) => {
      const chunkRows = byChunk.get(row.chunk);
      if (chunkRows) {
        chunkRows.push(row);
      } else {
        byChunk.set(row.chunk, [row]);
      }
    });
    for (const [chunk, chunkRows] of byChunk) {
      checkpoint(this.context);
      const stored = await this.previous.staging.readChunk('source', sobject, chunk).catch(() => {
        throw new PreviousDamagedError();
      });
      await onRecords(
        chunkRows.map(({ sourceId, row }) => {
          const original = stored[row];
          if (original?.Id !== sourceId) {
            throw new PreviousDamagedError();
          }
          const record = Object.fromEntries(queryFields.filter((field) => field in original).map((field) => [field, original[field]]));
          maskRecord(sobject, pending, record);
          return record;
        }),
      );
    }
  }

  private async readPreviousIds(state: NodeState, onIds: (ids: string[]) => Promise<void> | void) {
    for (let chunk = 0; chunk < state.idChunks; chunk++) {
      const [stored] = await this.previous.staging.readChunk('ids', state.name, chunk).catch(() => []);
      if (!stored) {
        throw new PreviousDamagedError();
      }
      await onIds(stored.ids);
    }
  }

  private async hasSameIds(state: NodeState, previousState: NodeState): Promise<boolean> {
    const previousIds = new Set<string>();
    await this.readPreviousIds(previousState, (ids) => ids.forEach((id) => previousIds.add(id)));
    const ids = new Set<string>();
    await readNodeIds(this.context.staging, state, (nodeIds) => nodeIds.forEach((id) => ids.add(id)));
    return ids.size === previousIds.size && Array.from(ids).every((id) => previousIds.has(id));
  }

  /** Hands over every record of a node that is found by a query. False, before the first one, when it has to be read. */
  async readNode(node: ScopeNode, parentState: NodeState | undefined, onRecords: OnRecords): Promise<boolean> {
    const { sobject } = node;
    const key = this.nodeKeys.get(node.id) as string;
    const state = this.nodes.get(key);
    if (!isQueried(node) || !state || !this.objects.has(sobject)) {
      return false;
    }
    if (parentState) {
      const [parentKey] = JSON.parse(key) as [string];
      const previousParent = this.nodes.get(parentKey);
      // The parents can be other records although they are chosen the same way, when those were read again
      if (!previousParent || !(await this.hasSameIds(parentState, previousParent))) {
        return false;
      }
    }
    let isComplete = true;
    await this.readPreviousIds(state, async (ids) => {
      isComplete &&= (await this.findRows(sobject, ids)).every(Boolean);
    });
    if (isComplete) {
      await this.readPreviousIds(state, async (ids) => {
        const rows = await this.findRows(sobject, ids);
        await this.readRows(
          sobject,
          rows.filter((row) => !!row),
          onRecords,
        );
      });
    }
    return isComplete;
  }

  /** Hands over the records that are stored. Resolves to the Ids that are not, which have to be read. */
  async readByIds(sobject: string, ids: string[], onRecords: OnRecords): Promise<string[]> {
    if (!this.objects.has(sobject)) {
      return ids;
    }
    const uniqueIds = Array.from(new Set(ids.map(to18)));
    const rows = await this.findRows(sobject, uniqueIds);
    await this.readRows(
      sobject,
      rows.filter((row) => !!row),
      onRecords,
    );
    return uniqueIds.filter((_, i) => !rows[i]);
  }
}

/** Gathers what is lost, with names that show nothing the new settings mask */
function createLostList(context: EngineContext) {
  const hideNames = createLostChoiceHider(context);
  const lost: LostChoice[] = [];
  let lostCount = 0;
  const add = async (choice: Omit<LostChoice, 'name'>, sourceId: string, identity: LedgerReference['identity']) => {
    lostCount++;
    if (lost.length >= MAX_LOST_LISTED) {
      return;
    }
    const describe = choice.sobject === 'Unknown' ? null : await getDescribe(context, 'source', choice.sobject);
    const nameField = describe && getNameField(describe);
    const name = (nameField && identity[nameField]) || identity.Name || identity.DeveloperName;
    lost.push(await hideNames({ ...choice, sourceId, name: name ? String(name) : sourceId }));
  };
  return {
    add,
    addFixed: (sobject: string, targetId: string, field = '') => {
      lostCount++;
      lost.push({ kind: 'fixed', sobject, name: field, targetId, reason: 'targetOrgChanged' });
    },
    get: () => ({ lost, lostCount }),
  };
}

type LostList = ReturnType<typeof createLostList>;

/** Target records chosen for lookups, and what is known about the records those point at, which saves reading it again */
async function carryOverReferences(
  context: EngineContext,
  previous: PreviousRun,
  { orgReason, reusesIdentities, lostList }: { orgReason: LostChoiceReason | null; reusesIdentities: boolean; lostList: LostList },
): Promise<number> {
  const { ledger } = context;
  const hideIdentity = createIdentityHider(context);
  let kept = 0;
  await previous.ledger.iterateReferences({}, async (page) => {
    checkpoint(context);
    const current = orgReason === 'sourceOrgChanged' ? [] : await ledger.getReferences(page.map(({ sourceId }) => sourceId));
    const isChosen = ({ method, targetId }: LedgerReference) => method === 'override' && !!targetId;
    const gone = new Set<string>();
    if (!orgReason) {
      const chosen = page.filter((reference, i) => isChosen(reference) && current[i]);
      for (const sobject of new Set(chosen.map((reference) => reference.sobject))) {
        const ofObject = chosen.filter((reference) => reference.sobject === sobject);
        (await findLostOverrides(context, sobject, ofObject)).forEach((sourceId) => gone.add(sourceId));
      }
    }
    const migrated = await ledger.getRecords(page.map(({ sourceId }) => sourceId));
    const updates: LedgerReference[] = [];
    for (let i = 0; i < page.length; i++) {
      const reference = page[i];
      const { sourceId, sobject, identity, identityHidden, targetId, targetLabel } = reference;
      const currentReference = current[i];
      const isKept = isChosen(reference) && !!currentReference && !orgReason && !gone.has(sourceId);
      const hasIdentity = reusesIdentities && !identityHidden && Object.keys(identity).length > 0;
      if (currentReference && (isKept || hasIdentity)) {
        updates.push(
          await hideIdentity({
            ...currentReference,
            ...(hasIdentity ? { identity } : {}),
            ...(isKept ? { targetId, targetLabel, method: 'override', matchedBy: reference.matchedBy, state: 'resolved' } : {}),
          }),
        );
      }
      if (isKept) {
        kept++;
      } else if (isChosen(reference)) {
        const reason = orgReason ?? (currentReference ? 'targetGone' : migrated[i] ? 'nowMigrated' : 'notSelected');
        await lostList.add({ kind: 'lookup', sobject, targetId: targetId ?? undefined, targetLabel, reason }, sourceId, identity);
      }
    }
    await ledger.putReferences(updates);
  });
  return kept;
}

/** Decisions about single records, such as which of several matches is the right one */
async function carryOverDecisions(
  context: EngineContext,
  previous: PreviousRun,
  { orgReason, previousRun, lostList }: { orgReason: LostChoiceReason | null; previousRun: LedgerRun; lostList: LostList },
): Promise<number> {
  const { ledger, recipe } = context;
  let kept = 0;
  await previous.ledger.iterateRecords({}, async (page) => {
    checkpoint(context);
    const decided = page.filter(({ decision, decisionIsOutcome }) => decision && !decisionIsOutcome);
    if (!decided.length) {
      return;
    }
    const current = orgReason === 'sourceOrgChanged' ? [] : await ledger.getRecords(decided.map(({ sourceId }) => sourceId));
    const getPlanKey = (sobject: string) => getMatchPlanKey(getObjectSettings(recipe, sobject));
    const reasons = decided.map(({ sobject, decisionPlan }, i): LostChoiceReason | null => {
      if (orgReason || !current[i]) {
        return orgReason ?? 'notSelected';
      }
      const madeUnder = decisionPlan ?? getMatchPlanKey(getObjectSettings(previousRun.recipe, sobject));
      return madeUnder === getPlanKey(sobject) ? null : 'matchSettingsChanged';
    });
    const getTargetId = ({ decision }: LedgerRecord) => (decision && 'targetId' in decision ? decision.targetId : null);
    const gone = new Set<string>();
    const toCheck = decided.filter((row, i) => !reasons[i] && getTargetId(row));
    for (const sobject of new Set(toCheck.map((row) => row.sobject))) {
      const ofObject = toCheck.filter((row) => row.sobject === sobject);
      const targets = ofObject.map((row) => ({ sourceId: row.sourceId, targetId: getTargetId(row) }));
      const notFound = await findLostOverrides(context, sobject, targets);
      // A choice of a record the user may only not see is kept, and asked about when it is used
      if (notFound.size && (await canSeeEveryRecord(context, sobject))) {
        notFound.forEach((sourceId) => gone.add(sourceId));
      }
    }
    const changes: { sourceId: string; patch: Partial<LedgerRecord> }[] = [];
    for (let i = 0; i < decided.length; i++) {
      const row = decided[i];
      const { sourceId, sobject, decision } = row;
      const reason = reasons[i] ?? (gone.has(sourceId) ? 'targetGone' : null);
      if (reason) {
        await lostList.add(
          { kind: 'decision', sobject, decision: decision?.kind, targetId: getTargetId(row) ?? undefined, reason },
          sourceId,
          { Name: row.name },
        );
      } else {
        const state = decision?.kind === 'skip' ? 'skipped' : 'pending';
        changes.push({ sourceId, patch: { decision, decisionPlan: getPlanKey(sobject), state } });
        kept++;
      }
    }
    await ledger.updateRecords(changes);
  });
  return kept;
}

/** Records the user said are new, when they were asked about because no earlier migration knew them */
async function carryOverConfirmations(context: EngineContext, previous: PreviousRun): Promise<void> {
  await previous.ledger.iterateRecords({}, async (page) => {
    checkpoint(context);
    const confirmed = page.filter(({ sobject, confirmedNewPlan }) => {
      return !!confirmedNewPlan && confirmedNewPlan === getMatchPlanKey(getObjectSettings(context.recipe, sobject));
    });
    if (confirmed.length) {
      // Ids that are not part of the selection any more are passed over
      await context.ledger.updateRecords(confirmed.map(({ sourceId, confirmedNewPlan }) => ({ sourceId, patch: { confirmedNewPlan } })));
    }
  });
}

/** Records of reused objects that the ones read now look up to, and nobody knew of when the reused ones were read */
async function countUnknownReferences({ ledger }: EngineContext, previous: PreviousRun): Promise<Record<string, number>> {
  const { reused = {} } = (await ledger.getRun()).extract;
  const counts: Record<string, number> = {};
  for (const sobject of Object.keys(reused)) {
    await ledger.iterateReferences({ sobject }, async (references) => {
      const sourceIds = references.map(({ sourceId }) => sourceId);
      const knownReferences = await previous.ledger.getReferences(sourceIds);
      const knownRecords = await previous.ledger.getRecords(sourceIds);
      const unknown = sourceIds.filter((_, i) => !knownReferences[i] && !knownRecords[i]).length;
      if (unknown) {
        counts[sobject] = (counts[sobject] ?? 0) + unknown;
      }
    });
  }
  return counts;
}

/**
 * Gives the records that were read the matches and decisions the user made by hand in the migration this one
 * replaces, and lists the ones that no longer apply. Can be repeated after an interruption.
 */
export async function carryOverChoices(context: EngineContext, previous: PreviousRun | null): Promise<CarriedOver> {
  if (!previous) {
    return { isPreviousMissing: true, kept: 0, lostCount: 0, lost: [] };
  }
  const { ledger, recipe, sourceOrgId, sourceInfo, targetInfo } = context;
  const { replaces } = await ledger.getRun();
  const previousRun = await previous.ledger.getRun();
  const isSameSource = isSameOrg(previousRun.sourceOrgId, sourceOrgId);
  const isSameTarget = isSameOrg(previousRun.targetOrgId, targetInfo.orgId);
  const orgReason: LostChoiceReason | null = !isSameSource ? 'sourceOrgChanged' : !isSameTarget ? 'targetOrgChanged' : null;
  const lostList = createLostList(context);

  const wasFixedLost = new Set<string>();
  const addFixed = (sobject: string, targetId: string, field?: string) => {
    const key = `${sobject}.${field ?? ''}`;
    if (!wasFixedLost.has(key)) {
      wasFixedLost.add(key);
      lostList.addFixed(sobject, targetId, field);
    }
  };
  const isGone = (value: unknown, now: unknown) => (isSameTarget ? !now : now !== value);
  // Also when the target is the same: the edit that took them away may never have finished reading
  Object.entries(previousRun.recipe.references).forEach(([sobject, { fixedTargetId }]) => {
    if (fixedTargetId && isGone(fixedTargetId, recipe.references[sobject]?.fixedTargetId)) {
      addFixed(sobject, fixedTargetId);
    }
  });
  Object.entries(previousRun.recipe.objects).forEach(([sobject, { constants = {} }]) => {
    Object.entries(constants).forEach(([field, value]) => {
      if (looksLikeId(value) && isGone(value, recipe.objects[sobject]?.constants?.[field])) {
        addFixed(sobject, value, field);
      }
    });
  });
  const { fixedTargetId: fixedUserId } = previousRun.recipe.users;
  if (fixedUserId && isGone(fixedUserId, recipe.users.fixedTargetId)) {
    addFixed('User', fixedUserId);
  }
  // Taken away by an earlier edit, and nothing was chosen instead since
  previousRun.carriedOver?.lost.forEach(({ kind, sobject, name, targetId }) => {
    const now = name
      ? recipe.objects[sobject]?.constants?.[name]
      : (recipe.references[sobject]?.fixedTargetId ?? (sobject === 'User' ? recipe.users.fixedTargetId : undefined));
    if (kind === 'fixed' && targetId && !now) {
      addFixed(sobject, targetId, name);
    }
  });
  const { readBy } = previousRun.extract;
  const reusesIdentities = isSameSource && !replaces?.readsAgain && !!readBy && readBy === sourceInfo?.userId;
  const keptReferences = await carryOverReferences(context, previous, { orgReason, reusesIdentities, lostList });
  const keptDecisions = await carryOverDecisions(context, previous, { orgReason, previousRun, lostList });
  if (!orgReason) {
    await carryOverConfirmations(context, previous);
  }
  const unknownReferences = await countUnknownReferences(context, previous);
  return {
    kept: keptReferences + keptDecisions,
    ...lostList.get(),
    ...(Object.keys(unknownReferences).length ? { unknownReferences } : {}),
  };
}
