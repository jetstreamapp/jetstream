export type AccessSourceKind = 'profile' | 'permission-set' | 'muting-permission-set';

/** Anything that can carry a permission: a profile (via its backing permission set), a permission set, or a muting set */
export interface AccessSource {
  id: string;
  label: string;
  kind: AccessSourceKind;
  /** Session-based permission set: assigned, but its permissions only apply once activated in a session */
  requiresSessionActivation?: boolean;
}

export interface AccessGroup {
  id: string;
  label: string;
  /** Session-based group: none of its members apply until the group is activated in a session */
  requiresSessionActivation?: boolean;
  /** Regular permission sets that make up the group */
  members: AccessSource[];
  /** Muting permission sets in the group; they only subtract from this group's members */
  mutingSets: AccessSource[];
}

/** Everything that contributes to one user's effective access */
export interface UserAccessSnapshot {
  /** Profile and permission sets assigned to the user directly (not through a group) */
  directSources: AccessSource[];
  groups: AccessGroup[];
}

export interface AccessGrant {
  source: AccessSource;
  viaGroup?: { id: string; label: string };
  /** Muting sets in the same group that remove this grant. Muting never reaches outside its own group. */
  mutedBy: AccessSource[];
  /** False when muted; a muted grant does not give the user access */
  effective: boolean;
  /** Comes from a session-based permission set or group, so it does not apply in a normal login */
  requiresSessionActivation?: boolean;
  /** Set when access comes from an override such as Modify All Data instead of the permission itself */
  overriddenBy?: string;
}

export interface AccessVerdict {
  permission: string;
  allowed: boolean;
  grants: AccessGrant[];
}

export type AccessQuestion =
  | { type: 'object'; sobject: string }
  | { type: 'field'; sobject: string; field: string }
  | { type: 'system-permission'; permissionField: string; label: string }
  | { type: SetupEntityQuestionType; id: string; name: string };

export type SetupEntityQuestionType = 'apex-class' | 'visualforce-page' | 'custom-permission';

/** Something the user can pick to ask about: a system permission, Apex class, Visualforce page or custom permission */
export interface AccessTargetOption {
  /** Record id for setup entities, the `Permissions*` column name for system permissions */
  id: string;
  label: string;
  apiName: string;
}

/** The bottom-line answer for one thing the user may want to do, after prerequisites are applied */
export interface AccessOutcome {
  label: string;
  allowed: boolean;
  /** Why a permission that looks granted is still not usable, or why it is denied */
  reason?: string;
}

export interface AccessUser {
  id: string;
  name: string;
  username: string;
  isActive: boolean;
  profileName?: string;
}

export interface AccessExplanation {
  user: AccessUser;
  question: AccessQuestion;
  snapshot: UserAccessSnapshot;
  verdicts: AccessVerdict[];
  outcomes: AccessOutcome[];
  /** Plain-language limits of this answer (record-level sharing, expired assignments, ...) */
  caveats: string[];
}
