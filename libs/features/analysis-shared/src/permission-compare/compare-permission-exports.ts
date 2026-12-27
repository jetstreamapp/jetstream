import { PermissionExportFindingCode } from '@jetstream/shared/constants';
import { PERMISSION_EXPORT_COVERAGE_VERSION, type PermissionExportCoverage, type PermissionExportFullResult } from '@jetstream/types';
import { buildPermissionExportFindings } from '../permission-export/build-permission-export-findings';

type Row = Record<string, unknown>;

export type PermissionChangeCategory =
  | 'permissionSet'
  | 'object'
  | 'field'
  | 'tab'
  | 'system'
  | 'assignment'
  | 'groupMembership'
  | 'muting';

export const PERMISSION_CHANGE_CATEGORY_LABELS: Record<PermissionChangeCategory, string> = {
  permissionSet: 'Profile / permission set',
  object: 'Object permission',
  field: 'Field permission',
  tab: 'Tab visibility',
  system: 'System permission',
  assignment: 'Assignment',
  groupMembership: 'Group membership',
  muting: 'Muting permission set',
};

export interface PermissionChange {
  key: string;
  change: 'added' | 'removed';
  category: PermissionChangeCategory;
  /** Profile permission set, permission set, or permission set group that holds the grant */
  parentId: string;
  parentLabel: string;
  /** Object, field, tab, system permission, assignee id or group member the grant is for */
  target: string;
  permission: string;
}

export interface PermissionFindingChange {
  key: string;
  change: 'new' | 'resolved';
  severity: string;
  code: string;
  parentId: string;
  parentLabel: string;
  target: string;
  message: string;
}

export type PermissionFindingsComparison =
  | { status: 'compared'; changes: PermissionFindingChange[]; unchangedCount: number }
  | { status: 'skipped'; reason: string };

export type PermissionExportComparison =
  | { status: 'incomparable'; reasons: string[] }
  | {
      status: 'compared';
      changes: PermissionChange[];
      findings: PermissionFindingsComparison;
      /** Anything that was not compared. Nothing listed here is reported as added, removed, new or resolved. */
      warnings: string[];
      objectScope: string[];
    };

const OBJECT_PERMISSION_FLAGS: [field: string, label: string][] = [
  ['PermissionsRead', 'Read'],
  ['PermissionsCreate', 'Create'],
  ['PermissionsEdit', 'Edit'],
  ['PermissionsDelete', 'Delete'],
  ['PermissionsViewAllRecords', 'View All Records'],
  ['PermissionsModifyAllRecords', 'Modify All Records'],
  ['PermissionsViewAllFields', 'View All Fields'],
];

const FIELD_PERMISSION_FLAGS: [field: string, label: string][] = [
  ['PermissionsRead', 'Read'],
  ['PermissionsEdit', 'Edit'],
];

type Grant = Omit<PermissionChange, 'change' | 'parentLabel'>;
type Grants = Map<string, Grant>;

function text(row: Row, key: string): string {
  const value = row[key];
  return typeof value === 'string' ? value.trim() : '';
}

function isTrue(row: Row, key: string): boolean {
  return row[key] === true || row[key] === 'true';
}

function addGrant(grants: Grants, category: PermissionChangeCategory, parentId: string, target: string, permission: string): void {
  if (!parentId || !target) {
    return;
  }
  const key = [category, parentId, target, permission].join('|');
  grants.set(key, { key, category, parentId, target, permission });
}

function sameMembers(first: readonly string[], second: readonly string[]): boolean {
  const firstSet = new Set(first);
  const secondSet = new Set(second);
  return firstSet.size === secondSet.size && [...firstSet].every((value) => secondSet.has(value));
}

function selectedIds(result: PermissionExportFullResult): string[] {
  const { profileIds, permissionSetIds } = result.requestPayload ?? {};
  return [profileIds, permissionSetIds].flatMap((ids) => (Array.isArray(ids) ? ids.map(String) : []));
}

function buildLabels(...results: PermissionExportFullResult[]): Map<string, string> {
  const labels = new Map<string, string>();
  // Later results win, so callers pass the current run last to show current names
  for (const result of results) {
    for (const row of result.permissionSets) {
      const profile = row.Profile as Row | undefined;
      const profileName = profile && typeof profile.Name === 'string' ? profile.Name : '';
      labels.set(text(row, 'Id'), profileName || text(row, 'Label') || text(row, 'Name') || text(row, 'Id'));
    }
    for (const row of [...result.permissionSetGroups, ...result.mutingPermissionSets]) {
      labels.set(text(row, 'Id'), text(row, 'MasterLabel') || text(row, 'DeveloperName') || text(row, 'Id'));
    }
  }
  return labels;
}

function coveredGroupIds(result: PermissionExportFullResult): Set<string> {
  return new Set(result.permissionSetGroupComponents.map((row) => text(row, 'PermissionSetGroupId')).filter(Boolean));
}

interface GrantScope {
  /** Categories that were fully loaded by both runs */
  comparable: ReadonlySet<PermissionChangeCategory>;
  systemPermissionFields: readonly string[];
  /** Groups whose assignments and muting sets were loaded by both runs */
  sharedGroupIds: ReadonlySet<string>;
  selected: ReadonlySet<string>;
}

function collectGrants(result: PermissionExportFullResult, scope: GrantScope): Grants {
  const grants: Grants = new Map();
  const { comparable } = scope;

  if (comparable.has('permissionSet')) {
    for (const row of result.permissionSets) {
      addGrant(grants, 'permissionSet', text(row, 'Id'), text(row, 'Id'), 'Returned by Salesforce');
    }
  }
  if (comparable.has('object')) {
    for (const row of result.objectPermissions) {
      for (const [field, label] of OBJECT_PERMISSION_FLAGS) {
        if (isTrue(row, field)) {
          addGrant(grants, 'object', text(row, 'ParentId'), text(row, 'SobjectType'), label);
        }
      }
    }
  }
  if (comparable.has('field')) {
    for (const row of result.fieldPermissions) {
      for (const [field, label] of FIELD_PERMISSION_FLAGS) {
        if (isTrue(row, field)) {
          addGrant(grants, 'field', text(row, 'ParentId'), text(row, 'Field'), label);
        }
      }
    }
  }
  if (comparable.has('tab')) {
    for (const row of result.permissionSetTabSettings) {
      addGrant(grants, 'tab', text(row, 'ParentId'), text(row, 'Name'), text(row, 'Visibility'));
    }
  }
  if (comparable.has('system')) {
    for (const row of result.permissionSets) {
      for (const field of scope.systemPermissionFields) {
        if (isTrue(row, field)) {
          addGrant(grants, 'system', text(row, 'Id'), field.replace(/^Permissions/, ''), 'Enabled');
        }
      }
    }
  }
  if (comparable.has('assignment')) {
    for (const row of result.permissionSetAssignments) {
      const groupId = text(row, 'PermissionSetGroupId');
      // A group is only loaded while a selected permission set belongs to it, so a group missing from one run
      // says nothing about who was assigned to it
      if (groupId && !scope.sharedGroupIds.has(groupId) && !scope.selected.has(text(row, 'PermissionSetId'))) {
        continue;
      }
      addGrant(grants, 'assignment', groupId || text(row, 'PermissionSetId'), text(row, 'AssigneeId'), 'Assigned');
    }
  }
  if (comparable.has('groupMembership')) {
    for (const row of result.permissionSetGroupComponents) {
      addGrant(grants, 'groupMembership', text(row, 'PermissionSetGroupId'), text(row, 'PermissionSetId'), 'Member');
    }
  }
  if (comparable.has('muting')) {
    for (const row of result.mutingPermissionSets) {
      const groupId = text(row, 'PermissionSetGroupId');
      if (scope.sharedGroupIds.has(groupId)) {
        addGrant(grants, 'muting', groupId, text(row, 'Id'), 'Mutes group');
      }
    }
  }
  return grants;
}

/** Stable across runs: excludes the message, whose wording changes with group and muting context */
function findingKey(finding: Row): string {
  return ['code', 'parentId', 'objectApiName', 'fieldApiName', 'systemPermission'].map((key) => text(finding, key)).join('|');
}

function compareFindings(
  baseline: PermissionExportFullResult & { coverage: PermissionExportCoverage },
  current: PermissionExportFullResult & { coverage: PermissionExportCoverage },
  labels: Map<string, string>,
  warnings: string[],
): PermissionFindingsComparison {
  if (baseline.coverage.truncatedCategories.length > 0 || current.coverage.truncatedCategories.length > 0) {
    return { status: 'skipped', reason: 'A run hit the row limit, so issues cannot be compared reliably.' };
  }
  if (!sameMembers(baseline.coverage.systemPermissionFields, current.coverage.systemPermissionFields)) {
    return {
      status: 'skipped',
      reason: 'The runs queried different system permissions, so their issues were found with different inputs.',
    };
  }

  const canCompareTabs = baseline.coverage.knownObjectApiNames.length > 0 && current.coverage.knownObjectApiNames.length > 0;
  if (!canCompareTabs) {
    warnings.push('Tab visibility issues were not compared because a run could not load the list of objects.');
  }
  const knownObjectApiNames = canCompareTabs
    ? [...new Set([...baseline.coverage.knownObjectApiNames, ...current.coverage.knownObjectApiNames])]
    : [];

  // Both runs are evaluated again with today's rules, so a rule change never reads as an org change
  const evaluate = (result: PermissionExportFullResult & { coverage: PermissionExportCoverage }) =>
    buildPermissionExportFindings(result.objectPermissions, result.fieldPermissions, {
      permissionSets: result.permissionSets,
      permissionSetAssignments: result.permissionSetAssignments,
      permissionSetGroupComponents: result.permissionSetGroupComponents,
      mutingPermissionSets: result.mutingPermissionSets,
      permissionSetTabSettings: result.permissionSetTabSettings,
      objectScope: result.coverage.objectScope,
      knownObjectApiNames,
    });
  const baselineRows = evaluate(baseline);
  const currentRows = evaluate(current);

  if ([...baselineRows, ...currentRows].some(({ code }) => code === PermissionExportFindingCode.FINDINGS_TRUNCATED)) {
    return { status: 'skipped', reason: 'A run has more issues than can be kept, so issues cannot be compared.' };
  }

  const baselineByKey = new Map(baselineRows.map((finding) => [findingKey(finding), finding]));
  const currentByKey = new Map(currentRows.map((finding) => [findingKey(finding), finding]));

  const toChange = (change: PermissionFindingChange['change'], key: string, finding: Row): PermissionFindingChange => ({
    key: `${change}|${key}`,
    change,
    severity: text(finding, 'severity'),
    code: text(finding, 'code'),
    parentId: text(finding, 'parentId'),
    parentLabel: labels.get(text(finding, 'parentId')) ?? text(finding, 'parentId'),
    target: text(finding, 'fieldApiName') || text(finding, 'objectApiName') || text(finding, 'systemPermission'),
    message: text(finding, 'message'),
  });

  const added = [...currentByKey].filter(([key]) => !baselineByKey.has(key)).map(([key, finding]) => toChange('new', key, finding));
  const resolved = [...baselineByKey].filter(([key]) => !currentByKey.has(key)).map(([key, finding]) => toChange('resolved', key, finding));

  return {
    status: 'compared',
    changes: [...added, ...resolved].sort((first, second) => first.key.localeCompare(second.key)),
    unchangedCount: currentByKey.size - added.length,
  };
}

function hasCurrentCoverage(
  result: PermissionExportFullResult,
): result is PermissionExportFullResult & { coverage: PermissionExportCoverage } {
  return result.coverage?.version === PERMISSION_EXPORT_COVERAGE_VERSION;
}

/**
 * Observed configuration differences between two saved permission exports of the same org and Salesforce user
 * (the caller guarantees that, since history is stored per org and user).
 *
 * Anything that either run did not fully load is left out and named in `warnings`, so missing data is never
 * reported as a removed grant or a resolved issue.
 */
export function comparePermissionExports(
  baseline: PermissionExportFullResult,
  current: PermissionExportFullResult,
): PermissionExportComparison {
  if (!hasCurrentCoverage(baseline) || !hasCurrentCoverage(current)) {
    const which = hasCurrentCoverage(current) ? 'The baseline' : 'This run';
    return {
      status: 'incomparable',
      reasons: [`${which} was saved by a different version and does not record what it loaded. Run a new analysis to use as a baseline.`],
    };
  }

  const reasons: string[] = [];
  if (!sameMembers(selectedIds(baseline), selectedIds(current))) {
    reasons.push('The runs include different profiles or permission sets.');
  }
  if (!sameMembers(baseline.coverage.objectScope, current.coverage.objectScope)) {
    reasons.push('The runs were limited to different objects.');
  }
  if (reasons.length > 0) {
    return { status: 'incomparable', reasons };
  }

  const truncated = new Set([...baseline.coverage.truncatedCategories, ...current.coverage.truncatedCategories]);
  const warnings: string[] = [];
  const comparable = new Set<PermissionChangeCategory>();
  const requirements: Record<PermissionChangeCategory, string[]> = {
    permissionSet: ['permissionSets'],
    object: ['objectPermissions'],
    field: ['fieldPermissions'],
    tab: ['permissionSetTabSettings'],
    system: ['permissionSets'],
    assignment: ['permissionSetAssignments', 'permissionSetGroupComponents'],
    groupMembership: ['permissionSetGroupComponents'],
    muting: ['mutingPermissionSets', 'permissionSetGroupComponents'],
  };
  for (const [category, required] of Object.entries(requirements) as [PermissionChangeCategory, string[]][]) {
    if (required.some((name) => truncated.has(name))) {
      warnings.push(`${PERMISSION_CHANGE_CATEGORY_LABELS[category]} changes were not compared because a run hit the row limit.`);
    } else {
      comparable.add(category);
    }
  }

  const currentFields = new Set(current.coverage.systemPermissionFields);
  const systemPermissionFields = baseline.coverage.systemPermissionFields.filter((field) => currentFields.has(field));
  if (!sameMembers(baseline.coverage.systemPermissionFields, current.coverage.systemPermissionFields)) {
    warnings.push('Some system permissions were only queried by one run and were not compared.');
  }

  const baselineGroups = coveredGroupIds(baseline);
  const currentGroups = coveredGroupIds(current);
  const sharedGroupIds = new Set([...baselineGroups].filter((id) => currentGroups.has(id)));
  if (sharedGroupIds.size !== baselineGroups.size || sharedGroupIds.size !== currentGroups.size) {
    warnings.push('Assignments and muting for permission set groups that only one run loaded were not compared.');
  }

  const scope: GrantScope = { comparable, systemPermissionFields, sharedGroupIds, selected: new Set(selectedIds(current)) };
  const baselineGrants = collectGrants(baseline, scope);
  const currentGrants = collectGrants(current, scope);
  const labels = buildLabels(baseline, current);

  const toChange = (change: PermissionChange['change'], grant: Grant): PermissionChange => ({
    ...grant,
    key: `${change}|${grant.key}`,
    change,
    parentLabel: labels.get(grant.parentId) ?? grant.parentId,
    // Group members and muting sets are ids of things that have names; assignees stay as ids
    target: grant.category === 'assignment' ? grant.target : (labels.get(grant.target) ?? grant.target),
  });
  const changes = [
    ...[...currentGrants.values()].filter(({ key }) => !baselineGrants.has(key)).map((grant) => toChange('added', grant)),
    ...[...baselineGrants.values()].filter(({ key }) => !currentGrants.has(key)).map((grant) => toChange('removed', grant)),
  ].sort((first, second) => first.key.localeCompare(second.key));

  return {
    status: 'compared',
    changes,
    findings: compareFindings(baseline, current, labels, warnings),
    warnings,
    objectScope: current.coverage.objectScope,
  };
}
