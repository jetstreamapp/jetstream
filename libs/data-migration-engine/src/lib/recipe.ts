import { z } from 'zod';
import { getOpenDroppedConstants } from './fixed-targets';
import { looksLikeId } from './soql';
import type { MigrationRecipe, ObjectSettings, RecipeSetup, ReferencePolicy, RunOptions, ScopeNode, UserPolicy } from './types';

export const DEFAULT_RUN_OPTIONS: RunOptions = {
  batchSize: 200,
  bulkThreshold: 10_000,
  bulkBatchSize: 5_000,
  bulkSerial: false,
  bulkQueryThreshold: 20_000,
  allowDuplicates: false,
  runAssignmentRules: false,
  preserveAuditFields: false,
  writeOrphans: false,
  maxRecords: 1_000_000,
};

export const DEFAULT_USER_POLICY: UserPolicy = { onUnresolved: 'runningUser', onInactive: 'treatAsUnresolved' };

export const DEFAULT_OBJECT_SETTINGS: ObjectSettings = {
  writeMode: 'create',
  matchKeys: [],
  onAmbiguous: 'ask',
  fields: { mode: 'allExcept', names: [] },
  fieldMap: {},
  valueMap: {},
  constants: {},
  blanks: 'skip',
  remapIdsInFields: [],
  masks: [],
};

export const DEFAULT_REFERENCE_POLICY: ReferencePolicy = {
  mode: 'resolve',
  methods: ['sameId', 'match'],
  matchFields: [],
  onUnresolved: 'empty',
};

const scopeViaSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('root'),
    where: z.string().optional(),
    ids: z.array(z.string().refine(looksLikeId, 'This is not a record Id')).min(1, 'There are no record Ids').optional(),
    orderBy: z.string().optional(),
    limit: z.number().int().positive().optional(),
  }),
  z.object({ kind: z.literal('parent'), field: z.string().min(1) }),
  z.object({
    kind: z.literal('child'),
    field: z.string().min(1),
    where: z.string().optional(),
    orderBy: z.string().optional(),
    limitPerParent: z.number().int().positive().optional(),
  }),
]);

const scopeNodeSchema: z.ZodType<ScopeNode> = z.lazy(() =>
  z.object({
    id: z.string().min(1),
    sobject: z.string().min(1),
    via: scopeViaSchema,
    children: z.array(scopeNodeSchema),
  }),
);

const matchKeySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('fields'), fields: z.array(z.string().min(1)).min(1) }),
  z.object({ kind: z.literal('sameId') }),
  z.object({ kind: z.literal('previousRun'), writtenOnly: z.boolean().optional() }),
]);

const objectSettingsSchema = z
  .object({
    writeMode: z.enum(['create', 'upsert', 'update', 'useExisting', 'insertIfAbsent']),
    matchKeys: z.array(matchKeySchema),
    onAmbiguous: z.enum(['ask', 'mostRecentlyModified', 'oldest', 'createNew', 'skip']),
    fields: z.object({ mode: z.enum(['allExcept', 'only']), names: z.array(z.string()) }),
    fieldMap: z.record(z.string(), z.string()),
    valueMap: z.record(z.string(), z.record(z.string(), z.string())),
    constants: z.record(z.string(), z.unknown()),
    blanks: z.enum(['skip', 'clear']),
    remapIdsInFields: z.array(z.string()),
    masks: z.array(
      z.object({
        field: z.string(),
        kind: z.enum(['fakeEmail', 'invalidEmail', 'fakeName', 'fakePhone', 'scramble', 'constant', 'blank', 'none']),
        value: z.string().optional(),
      }),
    ),
  })
  .partial();

const referencePolicySchema = z
  .object({
    mode: z.enum(['resolve', 'bringAlong']),
    methods: z.array(z.enum(['sameId', 'match'])),
    matchFields: z.array(z.string()),
    onUnresolved: z.enum(['empty', 'block', 'fixed', 'keep']),
    fixedTargetId: z.string().optional(),
  })
  .partial();

export const migrationRecipeSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  roots: z.array(scopeNodeSchema).min(1),
  objects: z.record(z.string(), objectSettingsSchema),
  references: z.record(z.string(), referencePolicySchema),
  users: z.object({
    onUnresolved: z.enum(['runningUser', 'fixed', 'empty', 'block']),
    fixedTargetId: z.string().optional(),
    onInactive: z.enum(['treatAsUnresolved', 'keep']),
  }),
  options: z.object({
    batchSize: z.number().int().min(1).max(200),
    bulkThreshold: z.number().int().min(0),
    bulkBatchSize: z.number().int().min(1).max(10_000),
    bulkSerial: z.boolean(),
    bulkQueryThreshold: z.number().int().min(0),
    allowDuplicates: z.boolean(),
    runAssignmentRules: z.boolean(),
    canary: z.boolean().optional(),
    preserveAuditFields: z.boolean(),
    writeOrphans: z.boolean(),
    maskContactDetails: z.boolean().optional(),
    maxRecords: z.number().int().positive(),
  }),
  setup: z
    .object({
      action: z.enum(['create', 'refresh']).optional(),
      isProposedAction: z.boolean().optional(),
      useSameId: z.boolean().optional(),
      offersSameId: z.boolean().optional(),
      filledIn: z.record(z.string(), z.string()).optional(),
      filledInKeys: z.record(z.string(), z.string()).optional(),
      filledInActions: z.record(z.string(), z.string()).optional(),
      isDefaultMasking: z.boolean().optional(),
      declinedParents: z.array(z.string()).optional(),
      requiredParents: z.array(z.string()).optional(),
      targetOrgId: z.string().optional(),
      droppedConstants: z.record(z.string(), z.record(z.string(), z.string())).optional(),
    })
    .optional(),
});

/** Above this many records to write, the first batch is written on its own unless someone chose otherwise */
export const FIRST_BATCH_PAUSE_ABOVE = 200;

/** `writes` is what the review said. A load nobody reviewed, which only headless runs have, does not pause by default. */
export function pausesAfterFirstBatch({ canary }: Pick<RunOptions, 'canary'>, writes = 0): boolean {
  return canary ?? writes > FIRST_BATCH_PAUSE_ABOVE;
}

/** Identifies the action and match keys of an object */
export const getWriteKey = ({ writeMode, matchKeys }: Partial<ObjectSettings> = {}) => JSON.stringify([writeMode, matchKeys]);

/** Leaves out what says nothing, so two recipes that mean the same are the same */
function normalizeSetup(
  {
    filledIn,
    filledInKeys,
    filledInActions,
    useSameId,
    offersSameId,
    declinedParents,
    requiredParents,
    droppedConstants,
    ...setup
  }: RecipeSetup,
  objects: MigrationRecipe['objects'],
): RecipeSetup {
  // An object that was given other settings since is no longer filled in
  const getCurrent = (writeKeys: Record<string, string> = {}) =>
    Object.entries(writeKeys).filter(([sobject, writeKey]) => getWriteKey(objects[sobject]) === writeKey);
  const current = getCurrent(filledIn);
  const currentKeys = getCurrent(filledInKeys);
  const currentActions = getCurrent(filledInActions);
  const openConstants = getOpenDroppedConstants(droppedConstants, objects);
  return {
    ...setup,
    ...(useSameId ? { useSameId } : {}),
    ...(offersSameId ? { offersSameId } : {}),
    ...(declinedParents?.length ? { declinedParents } : {}),
    ...(requiredParents?.length ? { requiredParents } : {}),
    ...(current.length ? { filledIn: Object.fromEntries(current) } : {}),
    ...(currentKeys.length ? { filledInKeys: Object.fromEntries(currentKeys) } : {}),
    ...(currentActions.length ? { filledInActions: Object.fromEntries(currentActions) } : {}),
    ...(openConstants ? { droppedConstants: openConstants } : {}),
  };
}

/** Fills in everything a hand-written or older recipe may leave out, then validates it */
export function normalizeRecipe(input: unknown): MigrationRecipe {
  const raw = (input ?? {}) as Partial<MigrationRecipe>;
  const recipe = migrationRecipeSchema.parse({
    schemaVersion: 1,
    ...raw,
    objects: raw.objects ?? {},
    references: raw.references ?? {},
    users: { ...DEFAULT_USER_POLICY, ...raw.users },
    options: { ...DEFAULT_RUN_OPTIONS, ...raw.options },
  }) as MigrationRecipe;
  return recipe.setup ? { ...recipe, setup: normalizeSetup(recipe.setup, recipe.objects) } : recipe;
}

/**
 * Identifies the settings that decide which target record a source record becomes. A choice the user made for one
 * record only holds while these stay the same.
 */
export function getMatchPlanKey({ writeMode, matchKeys, onAmbiguous, fieldMap }: ObjectSettings): string {
  const mapped = matchKeys.flatMap((matchKey) => (matchKey.kind === 'fields' ? matchKey.fields.map((name) => fieldMap[name] ?? name) : []));
  return JSON.stringify([writeMode, matchKeys, onAmbiguous, mapped]);
}

/** The fields records are matched on, by their names in the source */
export function getMatchFields({ matchKeys }: ObjectSettings): string[] {
  return matchKeys.flatMap((matchKey) => (matchKey.kind === 'fields' ? matchKey.fields : []));
}

export function getObjectSettings(recipe: MigrationRecipe, sobject: string): ObjectSettings {
  return { ...DEFAULT_OBJECT_SETTINGS, ...recipe.objects[sobject] };
}

export function getReferencePolicy(recipe: MigrationRecipe, sobject: string): ReferencePolicy {
  return { ...DEFAULT_REFERENCE_POLICY, ...recipe.references[sobject] };
}

/**
 * Record Ids decide which records are read whenever they are part of the selection. An empty or broken list is an
 * error: reading without it would read every record of the object.
 */
export function assertRecordIds(roots: ScopeNode[]) {
  roots.forEach(({ sobject, via }) => {
    const ids: unknown = via.kind === 'root' ? via.ids : undefined;
    if (ids !== undefined && !(Array.isArray(ids) && ids.length && ids.every(looksLikeId))) {
      throw new Error(`The record Ids for ${sobject} are missing or not valid. Nothing was read.`);
    }
  });
}

/** Every node of the scope tree, parents before their children */
export function flattenScope(roots: ScopeNode[]): { node: ScopeNode; parent: ScopeNode | null }[] {
  const output: { node: ScopeNode; parent: ScopeNode | null }[] = [];
  const visit = (node: ScopeNode, parent: ScopeNode | null) => {
    output.push({ node, parent });
    node.children.forEach((child) => visit(child, node));
  };
  roots.forEach((root) => visit(root, null));
  return output;
}

/** Objects whose records are written: everything in the scope tree, plus referenced objects that are brought along */
export function getScopeObjects(recipe: Pick<MigrationRecipe, 'roots' | 'references'>): string[] {
  const broughtAlong = Object.keys(recipe.references).filter((sobject) => recipe.references[sobject].mode === 'bringAlong');
  return Array.from(new Set([...flattenScope(recipe.roots).map(({ node }) => node.sobject), ...broughtAlong]));
}
