import { ListItem, PermissionSetNoProfileRecord, PermissionSetWithProfileRecord, SelectionSetItem } from '@jetstream/types';

/**
 * Profiles and permission sets are listed by record id, which differs between orgs (prod vs sandbox), so a saved
 * selection stores their names instead.
 */

/** Salesforce keeps profile names unique within an org */
export function getProfilePortableItem(item: ListItem<string, PermissionSetWithProfileRecord>): SelectionSetItem {
  const name = item.meta?.Profile?.Name ?? item.label;
  return { key: name, label: name };
}

/**
 * Permission set names are only unique within a namespace - a managed package can ship one with the same name as
 * an unpackaged permission set - so the key carries the namespace, the same way Salesforce qualifies API names.
 */
export function getPermissionSetPortableItem(item: ListItem<string, PermissionSetNoProfileRecord>): SelectionSetItem {
  const name = item.meta?.Name ?? item.label;
  const namespacePrefix = item.meta?.NamespacePrefix;
  return { key: namespacePrefix ? `${namespacePrefix}__${name}` : name, label: item.label };
}
