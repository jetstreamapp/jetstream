import type {
  CompiledPlan,
  ExtractCheckpoint,
  HistoryGap,
  MigrationRecipe,
  PlanProblem,
  ReferenceState,
} from '@jetstream/data-migration-engine';
import { describeHistoryGap, getOpenDroppedConstants, getReferencePolicy } from '@jetstream/data-migration-engine';
import type { BlockedLookups } from './migration-object-row';

type ReferenceCounts = Partial<Record<ReferenceState, number>>;

/** These need the user's attention, so they are listed before the ones that were found */
export const OPEN_REFERENCE_STATES: ReferenceState[] = ['unresolved', 'ambiguous', 'inactive'];

/** Something on the match and configure step the user should look at before going on */
export interface AttentionItem {
  key: string;
  /** Errors have to be fixed. Warnings say what happens when nothing is changed. */
  severity: 'error' | 'warning';
  /** The object this is about. Null when there is nothing to open. */
  sobject: string | null;
  /** Where it is changed: the settings of the object, or the lookups to its records. An object can have both. */
  opens: 'object' | 'lookups' | null;
  message: string;
  outcome?: string;
  /** The records the user can say are new */
  historyGap?: HistoryGap;
  /** The records may have the same Id in the target, which is a way to match them */
  offersSameId?: boolean;
  /** Reading the records again is another way out */
  needsNewRead?: boolean;
  /** The field that was set to a record of another org, which the user can also leave without a fixed value */
  droppedConstant?: { sobject: string; field: string };
  /** Can be tried again */
  retriesHistory?: boolean;
  /** Records that were added are still to be read, which can be started from here */
  readsNow?: boolean;
}

/** Everything between the user and the review. `errors` and `waitingFor` are what is shown, so nothing else may block it. */
export interface ContinueState {
  /** To be fixed by the user */
  errors: AttentionItem[];
  warnings: AttentionItem[];
  /** What passes by itself, or cannot be changed here. Null when there is nothing to wait for. */
  waitingFor: string | null;
  canContinue: boolean;
}

const REFERENCE_LABELS: Record<string, string> = {
  BusinessHours: 'Business Hours',
  Group: 'Queue',
  Pricebook2: 'Price Book',
  PricebookEntry: 'Price Book Entry',
  Product2: 'Product',
  RecordType: 'Record Type',
  Unknown: 'Other',
};

/** Only the API name is known of an object that is looked up to but not migrated */
export function getReferenceLabel(sobject: string) {
  return REFERENCE_LABELS[sobject] ?? sobject;
}

/** Referenced records that lead to no usable target record, so what is chosen for them applies */
export function countOpenReferences(recipe: MigrationRecipe, sobject: string, counts: ReferenceCounts | undefined) {
  const { unresolved = 0, ambiguous = 0, inactive = 0 } = counts ?? {};
  const inactiveIsUsable = sobject === 'User' && recipe.users.onInactive === 'keep';
  return unresolved + ambiguous + (inactiveIsUsable ? 0 : inactive);
}

export function countReferences(counts: ReferenceCounts | undefined) {
  return Object.values(counts ?? {}).reduce((total, count) => total + (count ?? 0), 0);
}

/**
 * One record is to be used for everything that was not found, but it has not been chosen. `needed` has the objects a
 * copied lookup needs a record of. While that is not known, every object could be one.
 */
export function isFixedRecordMissing(
  recipe: MigrationRecipe,
  sobject: string,
  counts: ReferenceCounts | undefined,
  needed: ReadonlySet<string> | null,
) {
  const { onUnresolved, fixedTargetId } = sobject === 'User' ? recipe.users : getReferencePolicy(recipe, sobject);
  const isNeeded = !needed || needed.has(sobject);
  return onUnresolved === 'fixed' && !fixedTargetId && isNeeded && countOpenReferences(recipe, sobject, counts) > 0;
}

/** What happens to the lookups whose record was not found. Null when the user already chose a record for them. */
function describeOutcome(recipe: MigrationRecipe, sobject: string, runningUser: string): string | null {
  if (sobject === 'User') {
    switch (recipe.users.onUnresolved) {
      case 'fixed':
        return null;
      case 'block':
        return 'Records with these users are blocked';
      case 'empty':
        return 'New records: user fields are left blank. Existing records keep their users';
      default:
        return `New records: owner is set to ${runningUser}, other user fields are left blank. Existing records keep their users`;
    }
  }
  const { onUnresolved } = getReferencePolicy(recipe, sobject);
  if (sobject === 'RecordType') {
    return onUnresolved === 'block'
      ? 'Records with these record types are blocked'
      : 'New records: the default record type is used. Existing records keep theirs';
  }
  switch (onUnresolved) {
    case 'fixed':
      return null;
    case 'block':
      return 'Records with these lookups are blocked';
    case 'keep':
      return 'The source Id is kept';
    default:
      return sobject === 'Group'
        ? `New records: owner is set to ${runningUser}, other lookups are left blank. Existing records keep theirs`
        : 'Lookups are left blank';
  }
}

/** Adds the records that are blocked, which is known once the lookups were looked at */
function addBlocked(outcome: string, isBlockedByChoice: boolean, { count, isExact }: BlockedLookups) {
  if (!count) {
    return outcome;
  }
  const blocked = `${isExact ? '' : 'Up to '}${count.toLocaleString()} ${count === 1 ? 'record' : 'records'} will be blocked`;
  return isBlockedByChoice ? blocked : `${blocked}, because the lookup is required. Other ${outcome[0].toLowerCase()}${outcome.slice(1)}`;
}

/** Problems of the stored records that the plan does not report about the same field already */
export function getAddedProblems(problems: PlanProblem[], storedProblems: PlanProblem[]): PlanProblem[] {
  return storedProblems.filter(
    ({ sobject, field }) =>
      !problems.some((problem) => problem.severity === 'error' && problem.sobject === sobject && problem.field === field),
  );
}

/** Everything worth a look on the match and configure step, what stops the migration first */
export function getAttentionItems({
  recipe,
  plan,
  references,
  runningUser,
  historyGaps = [],
  missingIds = {},
  historyError = null,
  storedProblems = [],
  notUnique = {},
  neededReferences = null,
  blockedLookups = {},
  unreadObjects = [],
  canRead = true,
}: {
  recipe: MigrationRecipe;
  plan: Pick<CompiledPlan, 'order' | 'problems'> & Partial<Pick<CompiledPlan, 'objects'>>;
  references: Record<string, ReferenceCounts>;
  runningUser: string;
  historyGaps?: HistoryGap[];
  missingIds?: ExtractCheckpoint['missingIds'];
  /** Why it is not known what was migrated before */
  historyError?: string | null;
  /** What the stored records rule out, whatever the settings say now. The review refuses these as well. */
  storedProblems?: PlanProblem[];
  /** Object -> what to say about its match fields, for the ones that are not unique */
  notUnique?: Record<string, string>;
  /** Objects a copied lookup needs a record of. Null while that is not known. */
  neededReferences?: ReadonlySet<string> | null;
  /** Object that is looked up to -> the records that are blocked without it */
  blockedLookups?: Record<string, BlockedLookups>;
  /** Objects that were added to the migration without their records being read */
  unreadObjects?: string[];
  /** The source org is connected */
  canRead?: boolean;
}): AttentionItem[] {
  const errors: AttentionItem[] = historyGaps.map((gap) => ({
    key: `history-${gap.sobject}`,
    severity: 'error',
    sobject: gap.sobject,
    opens: 'object',
    historyGap: gap,
    message: describeHistoryGap(gap, plan.objects?.[gap.sobject]?.label ?? gap.sobject),
  }));
  if (unreadObjects.length) {
    const isOne = unreadObjects.length === 1;
    errors.unshift({
      key: 'unread',
      severity: 'error',
      sobject: null,
      opens: null,
      readsNow: true,
      message: `${unreadObjects.map(getReferenceLabel).join(', ')} ${isOne ? 'was' : 'were'} added to the migration, but ${
        isOne ? 'its' : 'their'
      } records have not been read`,
      ...(canRead ? {} : { outcome: 'Connect the source org to read them' }),
    });
  }
  Object.entries(getOpenDroppedConstants(recipe.setup?.droppedConstants, recipe.objects) ?? {}).forEach(([sobject, fields]) => {
    // An object that is not migrated any more is not written either
    if (!plan.order.includes(sobject)) {
      return;
    }
    Object.entries(fields).forEach(([field, value]) =>
      errors.push({
        key: `dropped-${sobject}-${field}`,
        severity: 'error',
        sobject,
        opens: 'object',
        droppedConstant: { sobject, field },
        message: `${sobject}.${field} was set to ${value}, a record of another org`,
        outcome: 'Choose a record of the target org, or remove the fixed value',
      }),
    );
  });
  if (historyError !== null) {
    errors.push({
      key: 'history-check',
      severity: 'error',
      sobject: null,
      opens: null,
      retriesHistory: true,
      message: `It could not be checked which records were migrated before. ${historyError}`,
    });
  }
  getAddedProblems(plan.problems, storedProblems).forEach(({ sobject = null, field, message }) =>
    errors.push({ key: `stored-${sobject}-${field}`, severity: 'error', sobject, opens: 'object', needsNewRead: true, message }),
  );
  const warnings: AttentionItem[] = Object.entries(missingIds).map(([nodeId, { sobject, selected, missing, first }]) => ({
    key: `missing-ids-${nodeId}`,
    severity: 'warning',
    sobject: null,
    opens: null,
    message: `${missing.toLocaleString()} of the ${selected.toLocaleString()} selected ${sobject} records were not found: ${first.join(', ')}${
      missing > first.length ? ` and ${(missing - first.length).toLocaleString()} more` : ''
    }`,
    outcome: 'They were deleted, cannot be copied, or you do not have access to them',
  }));
  Object.entries(notUnique).forEach(([sobject, message]) =>
    warnings.push({ key: `not-unique-${sobject}`, severity: 'warning', sobject, opens: 'object', message }),
  );
  plan.problems.forEach(({ severity, sobject, field, message, code }) => {
    // A warning about an object as a whole only explains how it is handled. One about a field is about a choice.
    if (severity === 'warning' && !field) {
      return;
    }
    const isPlanned = !!sobject && plan.order.includes(sobject);
    const offersSameId = isPlanned && code === 'MATCH_KEY_MISSING' && !!recipe.setup?.offersSameId;
    const hasSettings = isPlanned && code !== 'SELECTION';
    const item: AttentionItem = {
      key: `problem-${sobject}-${field}-${message}`,
      severity,
      // An object that could not be planned at all has no settings to open, and its settings do not change the selection
      sobject: hasSettings ? sobject : null,
      opens: hasSettings ? 'object' : null,
      message,
      ...(offersSameId ? { offersSameId, outcome: 'Some records of this package are in the target org with the same record Id' } : {}),
    };
    (severity === 'error' ? errors : warnings).push(item);
  });
  Object.entries(references).forEach(([sobject, counts]) => {
    const open = countOpenReferences(recipe, sobject, counts);
    if (!open || unreadObjects.includes(sobject) || (neededReferences && !neededReferences.has(sobject))) {
      return;
    }
    const isInactiveOpen = sobject === 'User' && recipe.users.onInactive !== 'keep';
    const inactive = isInactiveOpen ? (counts.inactive ?? 0) : 0;
    const problems = [
      ...(open > inactive ? [`${(open - inactive).toLocaleString()} not found`] : []),
      ...(inactive ? [`${inactive.toLocaleString()} inactive`] : []),
    ];
    const total = countReferences(counts).toLocaleString();
    const message = inactive
      ? `User lookups: ${problems.join(' and ')} of ${total} users`
      : `${getReferenceLabel(sobject)} lookups: ${open.toLocaleString()} of ${total} records not found`;
    const key = `reference-${sobject}`;
    if (isFixedRecordMissing(recipe, sobject, counts, neededReferences)) {
      errors.push({
        key,
        severity: 'error',
        sobject,
        opens: 'lookups',
        message,
        outcome: sobject === 'User' ? 'Select the user to use' : 'Select the record to use',
      });
      return;
    }
    const outcome = describeOutcome(recipe, sobject, runningUser);
    if (outcome) {
      const { onUnresolved } = sobject === 'User' ? recipe.users : getReferencePolicy(recipe, sobject);
      warnings.push({
        key,
        severity: 'warning',
        sobject,
        opens: 'lookups',
        message,
        outcome: blockedLookups[sobject] ? addBlocked(outcome, onUnresolved === 'block', blockedLookups[sobject]) : outcome,
      });
    }
  });
  return [...errors, ...warnings];
}

/** Whether the review can be opened, and everything that is in the way. The button and the list above the objects both use this. */
export function getContinueState({
  items,
  readOnlyReason,
  busy,
  isSaving,
  isCheckingHistory,
}: {
  items: AttentionItem[];
  readOnlyReason: string | null | undefined;
  busy: string | null;
  isSaving: boolean;
  isCheckingHistory: boolean;
}): ContinueState {
  const errors = items.filter(({ severity }) => severity === 'error');
  const waitingFor =
    readOnlyReason || busy || (isSaving ? 'Saving changes' : isCheckingHistory ? 'Looking for records that were migrated before' : null);
  return {
    errors,
    warnings: items.filter(({ severity }) => severity === 'warning'),
    waitingFor,
    canContinue: !errors.length && !waitingFor,
  };
}
