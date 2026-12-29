import type { CompiledPlan, HistoryGap, MigrationRecipe, ReferenceState } from '@jetstream/data-migration-engine';
import { describeHistoryGap, getReferencePolicy } from '@jetstream/data-migration-engine';

type ReferenceCounts = Partial<Record<ReferenceState, number>>;

/** Something on the match and configure step the user should look at before going on */
export interface AttentionItem {
  key: string;
  /** Errors have to be fixed. Warnings say what happens when nothing is changed. */
  severity: 'error' | 'warning';
  /** The object or lookup tab this is about. Null when there is nothing to open. */
  sobject: string | null;
  message: string;
  outcome?: string;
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

/** One record is to be used for everything that was not found, but it has not been chosen */
export function isFixedRecordMissing(recipe: MigrationRecipe, sobject: string, counts: ReferenceCounts | undefined) {
  const { onUnresolved, fixedTargetId } = sobject === 'User' ? recipe.users : getReferencePolicy(recipe, sobject);
  return onUnresolved === 'fixed' && !fixedTargetId && countOpenReferences(recipe, sobject, counts) > 0;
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
        return 'User fields are left blank';
      default:
        return `Owner is set to ${runningUser}, other user fields are left blank`;
    }
  }
  const { onUnresolved } = getReferencePolicy(recipe, sobject);
  if (sobject === 'RecordType') {
    return onUnresolved === 'block' ? 'Records with these record types are blocked' : 'The default record type is used';
  }
  switch (onUnresolved) {
    case 'fixed':
      return null;
    case 'block':
      return 'Records with these lookups are blocked';
    case 'keep':
      return 'The source Id is kept';
    default:
      return 'Lookups are left blank';
  }
}

/** Everything worth a look on the match and configure step, what stops the migration first */
export function getAttentionItems({
  recipe,
  plan,
  references,
  runningUser,
  historyGaps = [],
}: {
  recipe: MigrationRecipe;
  plan: Pick<CompiledPlan, 'order' | 'problems'> & Partial<Pick<CompiledPlan, 'objects'>>;
  references: Record<string, ReferenceCounts>;
  runningUser: string;
  historyGaps?: HistoryGap[];
}): AttentionItem[] {
  const errors: AttentionItem[] = historyGaps.map((gap) => ({
    key: `history-${gap.sobject}`,
    severity: 'error',
    sobject: gap.sobject,
    message: describeHistoryGap(gap, plan.objects?.[gap.sobject]?.label ?? gap.sobject),
  }));
  const warnings: AttentionItem[] = [];
  plan.problems.forEach(({ severity, sobject, field, message }) => {
    // A warning about an object as a whole only explains how it is handled. One about a field is about a choice.
    if (severity === 'warning' && !field) {
      return;
    }
    const item: AttentionItem = {
      key: `problem-${sobject}-${field}-${message}`,
      severity,
      // An object that could not be planned at all has no settings to open
      sobject: sobject && plan.order.includes(sobject) ? sobject : null,
      message,
    };
    (severity === 'error' ? errors : warnings).push(item);
  });
  Object.entries(references).forEach(([sobject, counts]) => {
    const open = countOpenReferences(recipe, sobject, counts);
    if (!open) {
      return;
    }
    const message = `${getReferenceLabel(sobject)} lookups: ${open.toLocaleString()} of ${countReferences(counts).toLocaleString()} records not found`;
    const key = `reference-${sobject}`;
    if (isFixedRecordMissing(recipe, sobject, counts)) {
      errors.push({
        key,
        severity: 'error',
        sobject,
        message,
        outcome: sobject === 'User' ? 'Select the user to use' : 'Select the record to use',
      });
      return;
    }
    const outcome = describeOutcome(recipe, sobject, runningUser);
    if (outcome) {
      warnings.push({ key, severity: 'warning', sobject, message, outcome });
    }
  });
  return [...errors, ...warnings];
}
