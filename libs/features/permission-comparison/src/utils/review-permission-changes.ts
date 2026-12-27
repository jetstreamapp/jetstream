import { SYSTEM_PERMISSION_DEPENDENT_CLOSURE, SYSTEM_PERMISSION_REQUIRED_CLOSURE } from '@jetstream/feature/manage-permissions';
import { HIGH_RISK_SYSTEM_PERMISSIONS } from '@jetstream/shared/constants';
import {
  FieldAccess,
  ObjectAccess,
  PERMISSION_DIFFERENCE_CATEGORIES,
  PermissionComparisonParentType,
  PermissionDifference,
  PermissionDifferenceCategory,
  PermissionDifferencesByCategory,
  PermissionSetMatch,
} from './permission-comparison-types';
import { getPermissionItemLabel, getTargetParentName } from './permission-row-labels';
import { describePermissionChange } from './permission-value-formatters';

const HIGH_RISK_SYSTEM_PERMISSION_FIELDS = new Set(HIGH_RISK_SYSTEM_PERMISSIONS.map(({ field }) => field));

export interface DirectionCounts {
  grant: number;
  revoke: number;
  mixed: number;
}

export interface PermissionChangeReview {
  total: number;
  directions: DirectionCounts;
  parents: { matchKey: string; label: string; name: string; type: PermissionComparisonParentType; directions: DirectionCounts }[];
  /** Changes that hand out access to all records or all data */
  highRiskGrants: { id: string; permission: string; parentName: string }[];
}

/** The part of the change that hands out access to everything, or null when there is none */
function getHighRiskGrant(row: PermissionDifference): string | null {
  if (row.category === 'system') {
    return row.direction === 'grant' && HIGH_RISK_SYSTEM_PERMISSION_FIELDS.has(row.itemName) ? row.itemLabel : null;
  }
  if (row.category !== 'object') {
    return null;
  }
  // Modify All includes View All, so naming both would say the same thing twice
  if (row.source.modifyAll && !row.target.modifyAll) {
    return `Modify All on ${row.itemLabel}`;
  }
  return row.source.viewAll && !row.target.viewAll ? `View All on ${row.itemLabel}` : null;
}

function getEmptyDirectionCounts(): DirectionCounts {
  return { grant: 0, revoke: 0, mixed: 0 };
}

export function getPermissionChangeReview(rows: PermissionDifference[]): PermissionChangeReview {
  const directions = getEmptyDirectionCounts();
  const parentsByKey = new Map<string, PermissionChangeReview['parents'][number]>();
  rows.forEach(({ direction, matchKey, targetParentLabel, parentName, parentType }) => {
    if (!direction) {
      return;
    }
    const parent = parentsByKey.get(matchKey) || {
      matchKey,
      label: targetParentLabel,
      name: parentName,
      type: parentType,
      directions: getEmptyDirectionCounts(),
    };
    parentsByKey.set(matchKey, parent);
    directions[direction]++;
    parent.directions[direction]++;
  });

  return {
    total: rows.length,
    directions,
    parents: Array.from(parentsByKey.values()),
    highRiskGrants: rows.flatMap((row) => {
      const permission = getHighRiskGrant(row);
      return permission ? [{ id: row.id, permission, parentName: getTargetParentName(row) }] : [];
    }),
  };
}

function mergeAccess<Access extends ObjectAccess | FieldAccess>(source: Access, target: Access): Access {
  const targetAccess = target as Record<string, boolean>;
  return Object.fromEntries(Object.entries(source).map(([key, value]) => [key, value || targetAccess[key]])) as Access;
}

/**
 * The rows with everything that takes access away removed: rows that only revoke are dropped, and rows that do both keep
 * what the target already has. Access is only ever added, so nothing the target's other access depends on goes missing.
 */
export function getGrantOnlyRows(rows: PermissionDifference[]): PermissionDifference[] {
  return rows.flatMap((row): PermissionDifference[] => {
    if (row.direction === 'grant') {
      return [row];
    }
    if (row.direction !== 'mixed') {
      return [];
    }
    if (row.category === 'object') {
      const merged = { ...row, source: mergeAccess(row.source, row.target) };
      return [{ ...merged, ...describePermissionChange(merged) }];
    }
    if (row.category === 'field') {
      const merged = { ...row, source: mergeAccess(row.source, row.target) };
      return [{ ...merged, ...describePermissionChange(merged) }];
    }
    return [];
  });
}

/** A change that was not selected, but that selected ones rely on */
export interface RelatedChange {
  row: PermissionDifference;
  /** The selected change it is needed for, e.g. `Account.Rating and 2 more` */
  requiredBy: string;
}

function getRequiredByLabel(requiredBy: string[]): string {
  return requiredBy.length > 1 ? `${requiredBy[0]} and ${requiredBy.length - 1} more` : requiredBy[0];
}

/**
 * Changes that are not selected, but that selected ones rely on:
 * - system permissions Salesforce requires to be enabled, or disabled, along with a selected one. Without them it rejects
 *   the change.
 * - read access to the object of a selected field. Salesforce accepts the field on its own, but it has no effect. Only read
 *   access is added, whatever else the source grants on the object stays a difference that has to be selected on its own.
 */
export function getRelatedChanges(selectedRows: PermissionDifference[], differences: PermissionDifferencesByCategory): RelatedChange[] {
  const selectedIds = new Set(selectedRows.map(({ id }) => id));
  const wantedById = new Map<string, { direction: 'grant' | 'revoke'; requiredBy: string[] }>();

  const addWanted = (id: string, direction: 'grant' | 'revoke', row: PermissionDifference) => {
    const wanted = wantedById.get(id) || { direction, requiredBy: [] };
    wanted.requiredBy.push(getPermissionItemLabel(row));
    wantedById.set(id, wanted);
  };

  selectedRows.forEach((row) => {
    if (row.category === 'system') {
      const relatedPermissions =
        (row.source ? SYSTEM_PERMISSION_REQUIRED_CLOSURE : SYSTEM_PERMISSION_DEPENDENT_CLOSURE)[row.itemName] || [];
      relatedPermissions.forEach((permission) => addWanted(`system:${row.matchKey}:${permission}`, row.source ? 'grant' : 'revoke', row));
    } else if (row.category === 'field' && row.direction !== 'revoke') {
      addWanted(`object:${row.matchKey}:${row.sobject}`, 'grant', row);
    }
  });

  const objectChanges = differences.object.flatMap((row): RelatedChange[] => {
    const wanted = wantedById.get(row.id);
    if (!wanted || selectedIds.has(row.id) || row.blockedReason || !row.source.read || row.target.read) {
      return [];
    }
    const readOnlyRow = { ...row, source: { ...row.target, read: true } };
    return [{ row: { ...readOnlyRow, ...describePermissionChange(readOnlyRow) }, requiredBy: getRequiredByLabel(wanted.requiredBy) }];
  });

  const systemChanges = differences.system.flatMap((row): RelatedChange[] => {
    const wanted = wantedById.get(row.id);
    if (!wanted || selectedIds.has(row.id) || row.blockedReason || row.direction !== wanted.direction) {
      return [];
    }
    return [{ row, requiredBy: getRequiredByLabel(wanted.requiredBy) }];
  });

  return [...objectChanges, ...systemChanges];
}

/**
 * The refreshed version of rows that were chosen or reviewed earlier, limited to the ones that would still make the exact
 * same change. Anything else needs another look: the target or source changed, or only part of the row was reviewed (e.g.
 * just what it grants) and selecting it again would bring back the part that was left out.
 */
export function getUnchangedRows(
  reviewedRows: PermissionDifference[],
  differences: PermissionDifferencesByCategory,
): PermissionDifference[] {
  const reviewedById = new Map(reviewedRows.map((row) => [row.id, row]));
  return PERMISSION_DIFFERENCE_CATEGORIES.flatMap((category) =>
    (differences[category] as PermissionDifference[]).filter((row) => {
      const reviewed = reviewedById.get(row.id);
      return (
        !!reviewed && !row.blockedReason && row.changeDisplay === reviewed.changeDisplay && row.targetDisplay === reviewed.targetDisplay
      );
    }),
  );
}

/** One profile or permission set and how far apart the two orgs are for it */
export interface PermissionSetDifferenceSummary {
  match: PermissionSetMatch;
  countByCategory: Record<PermissionDifferenceCategory, number>;
  total: number;
  grant: number;
  revoke: number;
  /** Both grant and revoke */
  mixed: number;
  blocked: number;
}

export function getDifferenceSummaries(
  matches: PermissionSetMatch[],
  differences: PermissionDifferencesByCategory,
): PermissionSetDifferenceSummary[] {
  const summaryByKey = new Map<string, PermissionSetDifferenceSummary>(
    matches.map((match) => [
      match.key,
      { match, countByCategory: { object: 0, field: 0, tab: 0, setup: 0, system: 0 }, total: 0, grant: 0, revoke: 0, mixed: 0, blocked: 0 },
    ]),
  );
  PERMISSION_DIFFERENCE_CATEGORIES.forEach((category) => {
    differences[category].forEach(({ matchKey, blockedReason, direction }) => {
      const summary = summaryByKey.get(matchKey);
      if (!summary) {
        return;
      }
      summary.total++;
      summary.countByCategory[category]++;
      if (blockedReason) {
        summary.blocked++;
      } else if (direction) {
        summary[direction]++;
      }
    });
  });
  // Biggest differences first, which is where the attention is needed
  return Array.from(summaryByKey.values()).sort(
    (first, second) => second.total - first.total || first.match.label.localeCompare(second.match.label),
  );
}
