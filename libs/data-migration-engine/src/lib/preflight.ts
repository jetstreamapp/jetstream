import type { Field } from '@jetstream/types';
import { canCreate } from './modes';
import type { DescribeMap } from './plan';
import { isRequired } from './plan';
import type { LoadPreview } from './preview';
import { getReferencePolicy } from './recipe';
import type { CompiledPlan, MigrationRecipe, ObjectStats, PreflightIssue } from './types';

const TEXT_TYPES = new Set(['string', 'textarea', 'email', 'phone', 'url', 'encryptedstring']);
const MAX_VALUES_LISTED = 50;

function getActivePicklistValues({ picklistValues }: Field) {
  return new Set((picklistValues ?? []).filter(({ active }) => active).map(({ value }) => value));
}

export interface PreflightOptions {
  /** What a run will do. With it only records that will be written count. */
  preview?: LoadPreview[];
  /** Objects with lookups that were not found in the target. The records chosen for those have to be there. */
  unresolvedObjects?: Set<string>;
}

/**
 * What the describe of the target and the counts of what was read already say will be rejected: required fields
 * without a value, text that is too long and picklist values the target does not have. Without `stats` (nothing has
 * been read yet) only the first is known.
 */
export function runPreflight(
  recipe: MigrationRecipe,
  plan: CompiledPlan,
  targetDescribes: DescribeMap,
  stats: Record<string, ObjectStats> = {},
  { preview, unresolvedObjects = new Set() }: PreflightOptions = {},
): PreflightIssue[] {
  const issues: PreflightIssue[] = [];
  plan.order.forEach((sobject) => {
    const objectPlan = plan.objects[sobject];
    const { fields, constants, settings } = objectPlan;
    const targetDescribe = targetDescribes[sobject];
    if (!targetDescribe || settings.writeMode === 'useExisting') {
      return;
    }
    const objectStats = stats[sobject];
    const objectPreview = preview?.find((item) => item.sobject === sobject);
    const inserts = objectPreview?.insert;
    const written = objectPreview && objectPreview.insert + objectPreview.update;
    if (written === 0) {
      return;
    }
    const byTarget = new Map(fields.map((field) => [field.target, field]));
    const filled = new Set(constants.filter(({ value }) => value !== null && value !== '').map(({ target }) => target));
    const targetFields = new Map(targetDescribe.fields.map((field) => [field.name, field]));

    if (canCreate(settings.writeMode) && inserts !== 0) {
      targetDescribe.fields.filter(isRequired).forEach((targetField) => {
        if (filled.has(targetField.name)) {
          return;
        }
        const field = byTarget.get(targetField.name);
        if (!field) {
          issues.push({
            kind: 'requiredMissing',
            sobject,
            field: targetField.name,
            label: targetField.label,
            message: 'Required field with no source value. All new records will fail.',
            count: inserts ?? objectStats?.staged,
          });
          return;
        }
        const blank = objectPreview
          ? (objectPreview.insertBlanks?.[targetField.name] ?? 0)
          : objectStats
            ? objectStats.staged - (objectStats.fields[field.source]?.nonNull ?? 0)
            : 0;
        if (blank > 0) {
          issues.push({
            kind: 'requiredBlank',
            sobject,
            field: targetField.name,
            label: targetField.label,
            message: 'Required field is blank on some records.',
            count: blank,
          });
        }
      });
    }

    fields.forEach((field) => {
      const targetField = targetFields.get(field.target);
      const fieldStats = objectStats?.fields[field.source];
      if (!targetField || !fieldStats) {
        return;
      }
      const valueMap = settings.valueMap[field.source] ?? {};
      if (TEXT_TYPES.has(field.type) && field.length && fieldStats.maxLength > field.length) {
        issues.push({
          kind: 'tooLong',
          sobject,
          field: field.source,
          label: field.label,
          message: `Text too long: up to ${fieldStats.maxLength.toLocaleString()} characters, limit is ${field.length.toLocaleString()}.`,
        });
      }
      if (fieldStats.values && targetField.restrictedPicklist) {
        const allowed = getActivePicklistValues(targetField);
        const rejected = Object.entries(fieldStats.values).filter(([value]) => {
          const replacement = valueMap[value] ?? value;
          // Blank is a valid replacement. A required field that ends up blank is an issue of its own.
          return replacement !== '' && !allowed.has(replacement);
        });
        if (rejected.length) {
          issues.push({
            kind: 'picklistValue',
            sobject,
            field: field.source,
            label: field.label,
            message: `Picklist ${rejected.length === 1 ? 'value' : 'values'} not in the target org: ${rejected
              .slice(0, 5)
              .map(([value]) => value)
              .join(', ')}${rejected.length > 5 ? ', …' : ''}`,
            count: Math.min(
              rejected.reduce((sum, [, count]) => sum + count, 0),
              written ?? Infinity,
            ),
            values: rejected.slice(0, MAX_VALUES_LISTED).map(([value]) => value),
          });
        }
      }
    });
  });

  Object.keys(recipe.references).forEach((sobject) => {
    const { onUnresolved, fixedTargetId, mode } = getReferencePolicy(recipe, sobject);
    if (mode === 'resolve' && onUnresolved === 'fixed' && !fixedTargetId && unresolvedObjects.has(sobject)) {
      issues.push({
        kind: 'policyIncomplete',
        sobject,
        field: '',
        label: sobject,
        message: 'Select the record to use when a match is not found.',
      });
    }
  });
  if (recipe.users.onUnresolved === 'fixed' && !recipe.users.fixedTargetId && unresolvedObjects.has('User')) {
    issues.push({
      kind: 'policyIncomplete',
      sobject: 'User',
      field: '',
      label: 'User',
      message: 'Select the user to use when a match is not found.',
    });
  }
  return issues;
}
