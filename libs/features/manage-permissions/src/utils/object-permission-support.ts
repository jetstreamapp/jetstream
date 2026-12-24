// Shared with the Access Explainer, which must skip the same permissions
export { OBJECTS_WITHOUT_VIEW_ALL_MODIFY_ALL, supportsViewAllModifyAll } from '@jetstream/feature/analysis-shared';

export const VIEW_ALL_MODIFY_ALL_UNSUPPORTED_MESSAGE =
  'Salesforce does not support View All or Modify All for this object. Access is controlled through sharing settings instead.';

/** Shown on every locked checkbox in a managed permission set's column group. */
export const MANAGED_PERMISSION_SET_READ_ONLY_MESSAGE =
  'This permission set is provided by a managed package or by Salesforce. Salesforce does not allow its permissions to be changed, so it is shown for reference only.';

/** Shown on a checkbox when access is granted without a record that can be deleted to revoke it. */
export const IMPLIED_ACCESS_READ_ONLY_MESSAGE = 'Salesforce grants this access automatically, so it cannot be changed here.';

/**
 * Shown in place of the checkboxes for objects that accept `FieldPermissions` but have no
 * `ObjectPermissions` record (PricebookEntry, OpportunityLineItem, Task, ...). They stay in the object
 * list because their field permissions are still editable on the Field Permissions tab.
 */
export const OBJECT_PERMISSIONS_UNSUPPORTED_MESSAGE = 'Access is inherited from the parent object. Only field permissions can be set.';
