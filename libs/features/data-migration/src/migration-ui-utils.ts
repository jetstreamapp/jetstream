import type {
  MaskRule,
  MigrationRecipe,
  ObjectSettings,
  ProgressEvent,
  RecordState,
  ReferenceState,
} from '@jetstream/data-migration-engine';
import { ALLOW_PRODUCTION_TARGETS, getTargetBlockReason, looksLikeId, normalizeRecipe, to18 } from '@jetstream/data-migration-engine';
import type { ListItem, SalesforceOrgUi } from '@jetstream/types';

/**
 * A migration can never write back into the org it reads from, and for now only to sandbox and scratch orgs. This
 * explains it as soon as an org is selected. Jetstream may not have stored what kind of org it is, so an org without
 * a reason here is still asked before anything is read from the source.
 */
export function getTargetOrgBlockReason(
  sourceOrg: SalesforceOrgUi | null | undefined,
  targetOrg: SalesforceOrgUi | null | undefined,
  allowProduction = ALLOW_PRODUCTION_TARGETS,
) {
  if (!targetOrg) {
    return null;
  }
  if (sourceOrg && (sourceOrg.uniqueId === targetOrg.uniqueId || sourceOrg.organizationId === targetOrg.organizationId)) {
    return 'The target org must be different from the source org.';
  }
  // When reading the org failed while it was connected it is stored as "not a sandbox", and has no edition either
  const isKnownProduction = targetOrg.orgIsSandbox === false && !!targetOrg.orgOrganizationType;
  return isKnownProduction ? getTargetBlockReason({ label: getOrgLabel(targetOrg), isSandbox: false }, allowProduction) : null;
}

export const MASK_LABELS: Record<MaskRule['kind'], string> = {
  none: 'Not masked',
  fakeEmail: 'Fake email address',
  invalidEmail: 'Original address with .invalid added',
  fakeName: 'Fake name',
  fakePhone: 'Fake phone number',
  scramble: 'Scrambled text',
  constant: 'Same value for all records',
  blank: 'Blank',
};

export function getOrgLabel(org: SalesforceOrgUi) {
  return org.label || org.username;
}

export const RECORD_STATE_LABELS: Record<RecordState, string> = {
  pending: 'Pending',
  needsDecision: 'Needs decision',
  unchanged: 'No change',
  created: 'Inserted',
  updated: 'Updated',
  linked: 'Linked to existing',
  skipped: 'Skipped',
  failed: 'Failed',
  blocked: 'Blocked',
  unknown: 'Outcome unknown',
  undone: 'Undone',
  undoFailed: 'Undo failed',
};

/** The order states are shown in, most important first */
export const RECORD_STATE_ORDER: RecordState[] = [
  'failed',
  'blocked',
  'needsDecision',
  'unknown',
  'undoFailed',
  'pending',
  'created',
  'updated',
  'unchanged',
  'linked',
  'skipped',
  'undone',
];

export const PROBLEM_STATES: RecordState[] = ['failed', 'blocked', 'needsDecision', 'unknown', 'undoFailed'];

export const REFERENCE_STATE_LABELS: Record<ReferenceState, string> = {
  resolved: 'Found',
  unresolved: 'Not found',
  ambiguous: 'Multiple found',
  inactive: 'Inactive',
};

export const WRITE_MODE_ITEMS: ListItem[] = [
  { id: 'create', value: 'create', label: 'Insert: always insert new records' },
  { id: 'upsert', value: 'upsert', label: 'Upsert: update existing, insert missing' },
  { id: 'update', value: 'update', label: 'Update: update existing, skip missing' },
  { id: 'insertIfAbsent', value: 'insertIfAbsent', label: 'Insert missing: insert missing, leave existing unchanged' },
  { id: 'useExisting', value: 'useExisting', label: 'Link to existing: do not insert or update' },
];

/** One line on what a read is doing right now */
export function describeReadProgress(progress: ProgressEvent | null, getLabel: (sobject: string) => string) {
  if (!progress) {
    return 'Starting…';
  }
  const { step, sobject, done = 0, message } = progress;
  if (!sobject) {
    return message ?? 'Reading records…';
  }
  const label = getLabel(sobject);
  if (step === 'resolve') {
    return `Matching ${label} lookups in the target org${done ? `: ${done.toLocaleString()} checked` : '…'}`;
  }
  if (step === 'history') {
    return `Looking for ${label} records that were migrated before${done ? `: ${done.toLocaleString()} checked` : '…'}`;
  }
  return `Reading ${label} records${done ? `: ${done.toLocaleString()} read` : '…'}`;
}

export function formatBytes(bytes: number | null | undefined) {
  if (bytes === null || bytes === undefined) {
    return 'unknown';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function sumCounts(counts: Partial<Record<RecordState, number>> | undefined, states?: RecordState[]) {
  return (Object.entries(counts ?? {}) as [RecordState, number][]).reduce(
    (total, [state, count]) => total + (!states || states.includes(state) ? count : 0),
    0,
  );
}

export const REFRESH_METADATA_MESSAGES = [
  'Objects and fields are only shown when your user has access to them in the org.',
  'If an object or field was created recently in either org, reload the metadata.',
];

export interface ObjectRule {
  key: string;
  label: string;
  /** The settings without this rule */
  remove: (settings: Partial<ObjectSettings>) => Partial<ObjectSettings>;
}

function omit<T>(values: Record<string, T> | undefined, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(values ?? {}).filter(([name]) => name !== key));
}

/**
 * Everything the settings of one object do to its values. A recipe made by someone else can carry any of these, so
 * they are always shown, and each can be taken out.
 */
export function describeObjectRules({ constants, valueMap, fieldMap, masks, remapIdsInFields, blanks }: Partial<ObjectSettings>) {
  const rules: ObjectRule[] = [];
  Object.entries(constants ?? {}).forEach(([field, value]) =>
    rules.push({
      key: `constant-${field}`,
      label: `${field} is always set to ${value === null || value === '' ? 'blank' : `"${String(value)}"`}`,
      remove: (settings) => ({ constants: omit(settings.constants, field) }),
    }),
  );
  Object.entries(valueMap ?? {}).forEach(([field, values]) =>
    rules.push({
      key: `valueMap-${field}`,
      label: `${field}: ${Object.entries(values)
        .map(([from, to]) => `"${from}" becomes ${to ? `"${to}"` : 'blank'}`)
        .join(', ')}`,
      remove: (settings) => ({ valueMap: omit(settings.valueMap, field) }),
    }),
  );
  Object.entries(fieldMap ?? {}).forEach(([field, target]) =>
    rules.push({
      key: `fieldMap-${field}`,
      label: `${field} is copied to ${target}`,
      remove: (settings) => ({ fieldMap: omit(settings.fieldMap, field) }),
    }),
  );
  (masks ?? []).forEach(({ field, kind }) =>
    rules.push({
      key: `mask-${field}-${kind}`,
      label: kind === 'none' ? `${field} is not masked` : `${field} is masked (${MASK_LABELS[kind].toLowerCase()})`,
      remove: (settings) => ({ masks: (settings.masks ?? []).filter((mask) => mask.field !== field || mask.kind !== kind) }),
    }),
  );
  (remapIdsInFields ?? []).forEach((field) =>
    rules.push({
      key: `remap-${field}`,
      label: `Record Ids inside the text of ${field} are replaced`,
      remove: (settings) => ({ remapIdsInFields: (settings.remapIdsInFields ?? []).filter((name) => name !== field) }),
    }),
  );
  if (blanks === 'clear') {
    rules.push({
      key: 'blanks',
      label: 'Blank values clear the value of an existing record',
      remove: () => ({ blanks: 'skip' }),
    });
  }
  return rules;
}

/** Reads a recipe file, with a message a person can act on when it is not one */
export function parseRecipeFile(text: string): MigrationRecipe {
  let content: unknown;
  try {
    content = JSON.parse(text);
  } catch {
    throw new Error('This file is not a recipe. Choose a .recipe.json file that was exported from Data Migration.');
  }
  try {
    return normalizeRecipe(content);
  } catch (ex) {
    const [issue] = (ex as { issues?: { path: PropertyKey[]; message: string }[] }).issues ?? [];
    const place = issue?.path.length ? ` The problem is at "${issue.path.map(String).join('.')}": ${issue.message}` : '';
    throw new Error(`This recipe is not complete or was changed by hand in a way that cannot be read.${place}`, { cause: ex });
  }
}

/** Ids pasted from anywhere: a list, a spreadsheet column, a SOQL condition or record links */
export function parseRecordIds(text: string): { ids: string[]; invalid: string[] } {
  const tokens = text.split(/[^a-zA-Z0-9]+/).filter((token) => token.length > 0);
  const ids = Array.from(new Set(tokens.filter(looksLikeId).map(to18)));
  // Words around the Ids (https, lightning, view) are only worth mentioning when nothing else was found on their line
  const invalid = text
    .split(/[\n,;]+/)
    .map((line) => line.trim())
    .filter((line) => line && !line.split(/[^a-zA-Z0-9]+/).some(looksLikeId));
  return { ids, invalid };
}

/** A word can have the length of an Id, but one without any digit is not an Id */
function isRecordId(value: unknown) {
  return looksLikeId(value) && /\d/.test(value);
}

/** A fixed target record belongs to one org, so it means nothing once the target is another one. Neither does a record Id used as a fixed value. */
export function removeFixedTargets(recipe: MigrationRecipe): MigrationRecipe {
  return {
    ...recipe,
    objects: Object.fromEntries(
      Object.entries(recipe.objects).map(([sobject, settings]) => [
        sobject,
        {
          ...settings,
          constants: Object.fromEntries(Object.entries(settings.constants ?? {}).filter(([, value]) => !isRecordId(value))),
        },
      ]),
    ),
    users: { ...recipe.users, fixedTargetId: undefined },
    references: Object.fromEntries(
      Object.entries(recipe.references).map(([sobject, policy]) => [sobject, { ...policy, fixedTargetId: undefined }]),
    ),
  };
}

export function formatDuration(ms: number) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) {
    return 'less than a minute';
  }
  if (minutes < 60) {
    return `about ${minutes} minute${minutes === 1 ? '' : 's'}`;
  }
  const hours = Math.floor(minutes / 60);
  return `about ${hours} hour${hours === 1 ? '' : 's'}${minutes % 60 ? ` ${minutes % 60} minutes` : ''}`;
}
