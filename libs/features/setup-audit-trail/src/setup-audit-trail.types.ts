import { Maybe } from '@jetstream/types';

export interface SetupAuditTrailRecord {
  Id: string;
  Action: string;
  Section: Maybe<string>;
  Display: Maybe<string>;
  CreatedDate: string;
  /** Null when the change was made by Salesforce itself */
  CreatedBy: Maybe<{ Name: string; Username: string }>;
  DelegateUser: Maybe<string>;
  ResponsibleNamespacePrefix: Maybe<string>;
}

/** A record flattened for the table and export, with the action code made readable */
export interface SetupAuditTrailRow {
  Id: string;
  createdDate: string;
  user: string;
  username: string;
  section: string;
  action: string;
  actionCode: string;
  description: string;
  delegateUser: string;
  namespace: string;
}

export interface SetupAuditTrailFilters {
  user: string;
  section: string;
  searchText: string;
}

export const SETUP_AUDIT_TRAIL_ALL = '';
