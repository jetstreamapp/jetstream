import { supportsViewAllModifyAll } from '../permissionable-sobjects/permissionable-sobjects';
import type { AccessOutcome, AccessQuestion, AccessVerdict, SetupEntityQuestionType, UserAccessSnapshot } from './access-explainer.types';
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

interface ObjectPermission {
  field: string;
  label: string;
}

const OBJECT_READ: ObjectPermission = { field: 'PermissionsRead', label: 'Read' };
const OBJECT_EDIT: ObjectPermission = { field: 'PermissionsEdit', label: 'Edit' };

const OBJECT_PERMISSIONS: ObjectPermission[] = [
  OBJECT_READ,
  { field: 'PermissionsCreate', label: 'Create' },
  OBJECT_EDIT,
  { field: 'PermissionsDelete', label: 'Delete' },
  { field: 'PermissionsViewAllRecords', label: 'View All Records' },
  { field: 'PermissionsModifyAllRecords', label: 'Modify All Records' },
  { field: 'PermissionsViewAllFields', label: 'View All Fields' },
];

/** Not supported on some objects (Product2, Pricebook2, ...), so they are left out of the answer for those */
const VIEW_ALL_MODIFY_ALL_FIELDS = new Set(['PermissionsViewAllRecords', 'PermissionsModifyAllRecords']);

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

/**
 * System permissions that open every Apex class / Visualforce page, regardless of per-entity access.
 * Custom permissions have no such override.
 */
export const SETUP_ENTITY_OVERRIDES: Partial<Record<SetupEntityQuestionType, { systemField: string; label: string }>> = {
  'apex-class': { systemField: 'PermissionsAuthorApex', label: 'Author Apex' },
  'visualforce-page': { systemField: 'PermissionsCustomizeApplication', label: 'Customize Application' },
};

function sourcesWithFlag(rows: Row[], parentColumn: string, flagField: string): SourceGrantsPermission {
  const ids = new Set(rows.filter((row) => row[flagField] === true).map((row) => String(row[parentColumn])));
  return (sourceId) => ids.has(sourceId);
}

function sourcesWithRow(rows: Row[], parentColumn: string): SourceGrantsPermission {
  const ids = new Set(rows.map((row) => String(row[parentColumn])));
  return (sourceId) => ids.has(sourceId);
}

function resolveObjectVerdict(
  snapshot: UserAccessSnapshot,
  rows: AccessPermissionRows,
  { field, label }: ObjectPermission,
  labelPrefix = '',
): AccessVerdict {
  let verdict = resolveUserPermission(snapshot, `${labelPrefix}${label}`, sourcesWithFlag(rows.objectPermissions, 'ParentId', field));
  for (const { systemField, label: overrideLabel } of OBJECT_OVERRIDES[field] ?? []) {
    const override = resolveUserPermission(snapshot, overrideLabel, sourcesWithFlag(rows.permissionSets, 'Id', systemField));
    verdict = applyOverride(verdict, override, overrideLabel);
  }
  return verdict;
}

export interface AccessResult {
  /** One verdict per permission the question covers, with every grant that contributed */
  verdicts: AccessVerdict[];
  /** Bottom-line answers with prerequisites applied */
  outcomes: AccessOutcome[];
}

export interface ExplainUserAccessOptions {
  /** False for fields outside field-level security: they have no FieldPermissions rows and simply follow the object */
  hasFieldLevelSecurity?: boolean;
  /**
   * False for objects outside the `ObjectPermissions.SobjectType` allow-list (Task, OpportunityLineItem, ...):
   * their access rolls up to a parent, so there is no object permission for a field to depend on
   */
  hasObjectPermissions?: boolean;
  /** System, formula and auto-number fields that nobody can write, whatever their permissions say */
  isReadOnly?: boolean;
}

const READ_ONLY_FIELD_OUTCOME = { allowed: false, reason: 'Read-only field (system, formula or auto-number), so no one can edit it' };

function explainField(
  snapshot: UserAccessSnapshot,
  rows: AccessPermissionRows,
  { hasFieldLevelSecurity, hasObjectPermissions, isReadOnly }: Required<ExplainUserAccessOptions>,
): AccessResult {
  const objectRead = hasObjectPermissions ? resolveObjectVerdict(snapshot, rows, OBJECT_READ, 'Object: ') : undefined;
  const objectEdit = hasObjectPermissions ? resolveObjectVerdict(snapshot, rows, OBJECT_EDIT, 'Object: ') : undefined;
  const objectVerdicts = [objectRead, objectEdit].filter((verdict): verdict is AccessVerdict => !!verdict);
  if (!hasFieldLevelSecurity) {
    if (!objectRead || !objectEdit) {
      // Callers reject this combination up front; nothing in permissions would decide the answer
      return { verdicts: [], outcomes: [] };
    }
    return {
      verdicts: objectVerdicts,
      outcomes: [
        toOutcome('Read this field', objectRead),
        isReadOnly ? { label: 'Edit this field', ...READ_ONLY_FIELD_OUTCOME } : toOutcome('Edit this field', objectEdit),
      ],
    };
  }
  // View All Fields on the object grants read on every field without any FieldPermissions row
  const fieldRead = applyOverride(
    resolveUserPermission(snapshot, 'Field: Read', sourcesWithFlag(rows.fieldPermissions, 'ParentId', 'PermissionsRead')),
    resolveUserPermission(snapshot, 'View All Fields', sourcesWithFlag(rows.objectPermissions, 'ParentId', 'PermissionsViewAllFields')),
    'View All Fields',
  );
  const fieldEdit = resolveUserPermission(snapshot, 'Field: Edit', sourcesWithFlag(rows.fieldPermissions, 'ParentId', 'PermissionsEdit'));
  return {
    verdicts: [fieldRead, fieldEdit, ...objectVerdicts],
    // Field-level security is only usable when the object itself can be read / edited
    outcomes: [
      toOutcome('Read this field', fieldRead, objectRead ? [objectRead] : []),
      isReadOnly
        ? { label: 'Edit this field', ...READ_ONLY_FIELD_OUTCOME }
        : toOutcome('Edit this field', fieldEdit, objectEdit ? [fieldRead, objectEdit] : [fieldRead]),
    ],
  };
}

function withPlainOutcomes(verdicts: AccessVerdict[]): AccessResult {
  return { verdicts, outcomes: verdicts.map((verdict) => toOutcome(verdict.permission, verdict)) };
}

/** Turns loaded permission rows into verdicts for each permission the question covers, plus the bottom-line outcomes */
export function explainUserAccess(
  snapshot: UserAccessSnapshot,
  question: AccessQuestion,
  rows: AccessPermissionRows,
  { hasFieldLevelSecurity = true, hasObjectPermissions = true, isReadOnly = false }: ExplainUserAccessOptions = {},
): AccessResult {
  switch (question.type) {
    case 'object': {
      const permissions = supportsViewAllModifyAll(question.sobject)
        ? OBJECT_PERMISSIONS
        : OBJECT_PERMISSIONS.filter(({ field }) => !VIEW_ALL_MODIFY_ALL_FIELDS.has(field));
      return withPlainOutcomes(permissions.map((permission) => resolveObjectVerdict(snapshot, rows, permission)));
    }
    case 'field': {
      return explainField(snapshot, rows, { hasFieldLevelSecurity, hasObjectPermissions, isReadOnly });
    }
    case 'system-permission': {
      return withPlainOutcomes([
        resolveUserPermission(snapshot, question.label, sourcesWithFlag(rows.permissionSets, 'Id', question.permissionField)),
      ]);
    }
    case 'apex-class':
    case 'visualforce-page':
    case 'custom-permission': {
      const verdict = resolveUserPermission(snapshot, 'Enabled', sourcesWithRow(rows.setupEntityAccess, 'ParentId'));
      const override = SETUP_ENTITY_OVERRIDES[question.type];
      if (!override) {
        return withPlainOutcomes([verdict]);
      }
      const { systemField, label } = override;
      const overrideVerdict = resolveUserPermission(snapshot, label, sourcesWithFlag(rows.permissionSets, 'Id', systemField));
      return withPlainOutcomes([applyOverride(verdict, overrideVerdict, label)]);
    }
  }
}

const NOT_GRANTED_REASON = 'Not granted by the profile or any assigned permission set or group';

function describeDenial({ grants }: AccessVerdict): string {
  if (grants.length === 0) {
    return NOT_GRANTED_REASON;
  }
  const unmutedGrants = grants.filter(({ effective }) => effective);
  if (unmutedGrants.length === 0) {
    return 'Every grant is muted inside its permission set group';
  }
  // Every unmuted grant is session-based, otherwise the verdict would be allowed
  return 'Only granted by session-based permission sets, which apply only after they are activated in a session';
}

function toOutcome(label: string, verdict: AccessVerdict, prerequisites: AccessVerdict[] = []): AccessOutcome {
  if (!verdict.allowed) {
    return { label, allowed: false, reason: describeDenial(verdict) };
  }
  const missing = prerequisites.filter(({ allowed }) => !allowed).map(({ permission }) => permission);
  return missing.length > 0
    ? { label, allowed: false, reason: `Granted, but unusable without ${missing.join(' and ')}` }
    : { label, allowed: true };
}

export function getQuestionCaveats(question: AccessQuestion, { hasObjectPermissions = true }: ExplainUserAccessOptions = {}): string[] {
  const caveats = [
    'Shows permission-based access only. Record-level access (sharing rules, role hierarchy, ownership, teams) is not evaluated.',
    'Expired permission set assignments that Salesforce has not yet removed are treated as active.',
  ];
  if (question.type === 'object' && !supportsViewAllModifyAll(question.sobject)) {
    caveats.push(
      `Salesforce does not support View All Records or Modify All Records on ${question.sobject}, so they are not shown. Access beyond the user's own records is controlled through sharing settings.`,
    );
  }
  if (question.type === 'field') {
    caveats.push(
      hasObjectPermissions
        ? 'Field access also requires access to the object, shown above. Modify All Data is not applied to field-level security.'
        : `${question.sobject} has no object permissions of its own. Access to its records comes from the parent record or related system permissions, which are not evaluated here.`,
    );
  }
  return caveats;
}
