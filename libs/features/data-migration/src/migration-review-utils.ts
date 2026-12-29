import type { LoadPreview, MigrationRecipe, PreflightIssue, PreviewAction, RunOptions } from '@jetstream/data-migration-engine';
import { DEFAULT_RUN_OPTIONS, getReviewSettings } from '@jetstream/data-migration-engine';
import type { BlockingMigration } from './data/migration-registry';

const ASSIGNMENT_RULE_OBJECTS = ['Lead', 'Case'];

export const PREVIEW_COLUMNS: { key: PreviewAction; label: string; summary: string }[] = [
  { key: 'insert', label: 'Insert', summary: 'to insert' },
  { key: 'update', label: 'Update', summary: 'to update' },
  { key: 'unchanged', label: 'No change', summary: 'without changes' },
  { key: 'link', label: 'Link to existing', summary: 'linked to existing' },
  { key: 'skip', label: 'Skip', summary: 'skipped' },
  { key: 'blocked', label: 'Blocked', summary: 'blocked' },
  { key: 'needsDecision', label: 'Needs decision', summary: 'need a decision' },
];

/** Two recipes with the same key have the same preview. The engine holds an approval to the same rule. */
export function getPreviewKey(recipe: MigrationRecipe): string {
  return getReviewSettings(recipe);
}

export function usesAssignmentRules(sobjects: string[]): boolean {
  return sobjects.some((sobject) => ASSIGNMENT_RULE_OBJECTS.includes(sobject));
}

/** How many of the options under "Advanced options" are not the default */
export function countChangedOptions(options: RunOptions, sobjects: string[]): number {
  const keys: (keyof RunOptions)[] = ['writeOrphans', 'allowDuplicates', 'bulkSerial', 'batchSize'];
  if (usesAssignmentRules(sobjects)) {
    keys.push('runAssignmentRules');
  }
  return keys.filter((key) => options[key] !== DEFAULT_RUN_OPTIONS[key]).length;
}

export function sumPreview(
  preview: LoadPreview[],
  key: PreviewAction | 'ownersReplaced' | 'lookupsEmpty' | 'parentsKept' | 'done' | 'lookupUpdates',
): number {
  return preview.reduce((total, row) => total + (row[key] ?? 0), 0);
}

/** An incomplete lookup setting stops the migration from starting; every other issue only makes records fail */
export function getStartBlockedReason(issues: PreflightIssue[]): string | null {
  const incomplete = issues.filter(({ kind }) => kind === 'policyIncomplete');
  return incomplete.length ? `Select a record for: ${incomplete.map(({ label }) => label).join(', ')}` : null;
}

/** Why this migration waits for another one, and what ends that */
export function describeBlockingMigration({ name, reason }: BlockingMigration): string {
  if (reason === 'running') {
    return `The migration "${name}" is writing to this org right now. Wait until it is finished, then try again.`;
  }
  return reason === 'unknown'
    ? `The migration "${name}" sent records without getting an answer, so starting now could create duplicates. Open it to continue, undo or delete it.`
    : `The migration "${name}" stopped before it was finished, so starting now could create duplicates. Open it to continue, undo or delete it.`;
}
