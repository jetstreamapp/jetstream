import type { AccessOutcome, AccessQuestion, AccessVerdict, UserAccessSnapshot } from './access-explainer.types';
import { applyOverride, resolveUserPermission, SourceGrantsPermission } from './resolve-user-access';

type Row = Record<string, unknown>;

/** Permission rows already scoped to the question's object/field/entity and to the user's source ids */
export interface AccessPermissionRows {
  objectPermissions: Row[];
  fieldPermissions: Row[];
  /** PermissionSet rows (Id + Permissions* columns) for every source, used for system permissions and overrides */
  permissionSets: Row[];
  /** SetupEntityAccess rows for the Apex class / Visualforce page / custom permission being asked about */
  setupEntityAccess: Row[];
}

const OBJECT_PERMISSIONS = [
  { field: 'PermissionsRead', label: 'Read' },
  { field: 'PermissionsCreate', label: 'Create' },
  { field: 'PermissionsEdit', label: 'Edit' },
  { field: 'PermissionsDelete', label: 'Delete' },
  { field: 'PermissionsViewAllRecords', label: 'View All Records' },
  { field: 'PermissionsModifyAllRecords', label: 'Modify All Records' },
] as const;

/** System permissions that grant object access without any object permission row */
const OBJECT_OVERRIDES: Record<string, { systemField: string; label: string }[]> = {
  PermissionsRead: [
    { systemField: 'PermissionsViewAllData', label: 'View All Data' },
    { systemField: 'PermissionsModifyAllData', label: 'Modify All Data' },
  ],
  PermissionsViewAllRecords: [
    { systemField: 'PermissionsViewAllData', label: 'View All Data' },
    { systemField: 'PermissionsModifyAllData', label: 'Modify All Data' },
  ],
  PermissionsCreate: [{ systemField: 'PermissionsModifyAllData', label: 'Modify All Data' }],
  PermissionsEdit: [{ systemField: 'PermissionsModifyAllData', label: 'Modify All Data' }],
  PermissionsDelete: [{ systemField: 'PermissionsModifyAllData', label: 'Modify All Data' }],
  PermissionsModifyAllRecords: [{ systemField: 'PermissionsModifyAllData', label: 'Modify All Data' }],
};

function sourcesWithFlag(rows: Row[], parentColumn: string, flagField: string): SourceGrantsPermission {
  const ids = new Set(rows.filter((row) => row[flagField] === true).map((row) => String(row[parentColumn])));
  return (sourceId) => ids.has(sourceId);
}

function sourcesWithRow(rows: Row[], parentColumn: string): SourceGrantsPermission {
  const ids = new Set(rows.map((row) => String(row[parentColumn])));
  return (sourceId) => ids.has(sourceId);
}

function resolveObjectVerdicts(snapshot: UserAccessSnapshot, rows: AccessPermissionRows, labelPrefix = ''): AccessVerdict[] {
  return OBJECT_PERMISSIONS.map(({ field, label }) => {
    let verdict = resolveUserPermission(snapshot, `${labelPrefix}${label}`, sourcesWithFlag(rows.objectPermissions, 'ParentId', field));
    for (const { systemField, label: overrideLabel } of OBJECT_OVERRIDES[field] ?? []) {
      const override = resolveUserPermission(snapshot, overrideLabel, sourcesWithFlag(rows.permissionSets, 'Id', systemField));
      verdict = applyOverride(verdict, override, overrideLabel);
    }
    return verdict;
  });
}

/** Turns loaded permission rows into one verdict per permission the question covers */
export function explainUserAccess(snapshot: UserAccessSnapshot, question: AccessQuestion, rows: AccessPermissionRows): AccessVerdict[] {
  switch (question.type) {
    case 'object': {
      return resolveObjectVerdicts(snapshot, rows);
    }
    case 'field': {
      const objectVerdicts = resolveObjectVerdicts(snapshot, rows, 'Object: ');
      const objectRead = objectVerdicts.find(({ permission }) => permission === 'Object: Read');
      const objectEdit = objectVerdicts.find(({ permission }) => permission === 'Object: Edit');
      // View All Fields on the object grants read on every field without any FieldPermissions row
      const fieldRead = applyOverride(
        resolveUserPermission(snapshot, 'Field: Read', sourcesWithFlag(rows.fieldPermissions, 'ParentId', 'PermissionsRead')),
        resolveUserPermission(snapshot, 'View All Fields', sourcesWithFlag(rows.objectPermissions, 'ParentId', 'PermissionsViewAllFields')),
        'View All Fields',
      );
      return [
        fieldRead,
        resolveUserPermission(snapshot, 'Field: Edit', sourcesWithFlag(rows.fieldPermissions, 'ParentId', 'PermissionsEdit')),
        // Field access is only usable when the object itself can be read / edited
        ...(objectRead ? [objectRead] : []),
        ...(objectEdit ? [objectEdit] : []),
      ];
    }
    case 'system-permission': {
      return [resolveUserPermission(snapshot, question.label, sourcesWithFlag(rows.permissionSets, 'Id', question.permissionField))];
    }
    case 'apex-class':
    case 'visualforce-page':
    case 'custom-permission': {
      return [resolveUserPermission(snapshot, 'Enabled', sourcesWithRow(rows.setupEntityAccess, 'ParentId'))];
    }
  }
}

const NOT_GRANTED_REASON = 'Not granted by the profile or any assigned permission set or group';

function describeDenial({ grants }: AccessVerdict): string {
  return grants.length > 0 ? 'Every grant is muted inside its permission set group' : NOT_GRANTED_REASON;
}

function toOutcome(label: string, verdict: AccessVerdict | undefined, prerequisites: AccessVerdict[] = []): AccessOutcome {
  if (!verdict?.allowed) {
    return { label, allowed: false, reason: verdict ? describeDenial(verdict) : NOT_GRANTED_REASON };
  }
  const missing = prerequisites.filter(({ allowed }) => !allowed).map(({ permission }) => permission);
  return missing.length > 0
    ? { label, allowed: false, reason: `Granted, but unusable without ${missing.join(' and ')}` }
    : { label, allowed: true };
}

/**
 * Bottom-line answers for the question. Field outcomes fold in the object prerequisites, since
 * field-level security is only usable when the object itself can be read / edited.
 */
export function getAccessOutcomes(question: AccessQuestion, verdicts: AccessVerdict[]): AccessOutcome[] {
  const byPermission = new Map(verdicts.map((verdict) => [verdict.permission, verdict]));
  if (question.type !== 'field') {
    return verdicts.map((verdict) => toOutcome(verdict.permission, verdict));
  }
  const objectRead = byPermission.get('Object: Read');
  const objectEdit = byPermission.get('Object: Edit');
  const fieldRead = byPermission.get('Field: Read');
  const fieldEdit = byPermission.get('Field: Edit');
  // Fields outside field-level security have no field verdicts and simply follow the object
  if (!fieldRead || !fieldEdit) {
    return [toOutcome('Read this field', objectRead), toOutcome('Edit this field', objectEdit)];
  }
  return [
    toOutcome('Read this field', fieldRead, objectRead ? [objectRead] : []),
    toOutcome('Edit this field', fieldEdit, [fieldRead, ...(objectEdit ? [objectEdit] : [])]),
  ];
}

export function getQuestionCaveats(question: AccessQuestion): string[] {
  const caveats = [
    'Shows permission-based access only. Record-level access (sharing rules, role hierarchy, ownership, teams) is not evaluated.',
    'Permission set assignments with an expiration date are treated as active.',
  ];
  if (question.type === 'field') {
    caveats.push('Field access also requires access to the object, shown above. Modify All Data is not applied to field-level security.');
  }
  return caveats;
}
