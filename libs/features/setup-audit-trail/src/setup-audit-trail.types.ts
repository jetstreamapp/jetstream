import { Maybe } from '@jetstream/types';

export interface SetupAuditTrailRecord {
  Id: string;
  Action: Maybe<string>;
  Section: Maybe<string>;
  Display: Maybe<string>;
  CreatedDate: string;
  /** Null when the change was made by Salesforce itself */
  CreatedBy: Maybe<{ Name: Maybe<string>; Username: Maybe<string> }>;
  DelegateUser: Maybe<string>;
  ResponsibleNamespacePrefix: Maybe<string>;
}

/** A record flattened for the table and export, with the action code made readable */
export interface SetupAuditTrailRow {
  Id: string;
  createdDate: string;
  user: string;
  username: string;
  /** Identifies the user for filtering, since full names are not unique: the username, or the system label */
  userKey: string;
  section: string;
  action: string;
  actionCode: string;
  description: string;
  delegateUser: string;
  namespace: string;
}

export interface SetupAuditTrailFilters {
  /** A row's `userKey` */
  user: string;
  section: string;
  searchText: string;
}

export const SETUP_AUDIT_TRAIL_ALL = '';

/** A user/section filter option with how many rows have it */
export interface SetupAuditTrailFilterOption {
  value: string;
  label: string;
  count: number;
}
