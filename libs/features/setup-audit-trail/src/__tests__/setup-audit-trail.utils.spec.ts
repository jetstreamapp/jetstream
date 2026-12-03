import { SetupAuditTrailRecord as AuditRecord, SETUP_AUDIT_TRAIL_ALL } from '../setup-audit-trail.types';
import {
  EXPORT_HEADER,
  filterRows,
  getActionLabel,
  getCounts,
  getExportRecords,
  getFilterItemId,
  getFilterItems,
  getFilterValue,
  getSetupAuditTrailQuery,
  keepFilterIfPresent,
  SYSTEM_USER_LABEL,
  toRow,
} from '../setup-audit-trail.utils';

const records: AuditRecord[] = [
  {
    Id: '1',
    Action: 'createdCustomField',
    Section: 'Customize Account',
    Display: 'Created custom field Rating__c',
    CreatedDate: '2026-11-19T15:00:24.000+0000',
    CreatedBy: { Name: 'Ada Admin', Username: 'ada@example.com' },
    DelegateUser: null,
    ResponsibleNamespacePrefix: null,
  },
  {
    Id: '2',
    Action: 'PermSetAssign',
    Section: 'Manage Users',
    Display: 'Assigned permission set Sales',
    CreatedDate: '2026-11-18T15:00:24.000+0000',
    CreatedBy: null,
    DelegateUser: 'support',
    ResponsibleNamespacePrefix: 'ns',
  },
];

describe('getActionLabel', () => {
  it('humanizes camelCase codes', () => {
    expect(getActionLabel('createdCustomField')).toBe('Created custom field');
    expect(getActionLabel('changedDuplicateRule')).toBe('Changed duplicate rule');
  });

  it('uses overrides', () => {
    expect(getActionLabel('PermSetAssign')).toBe('Permission set assigned');
  });

  it('splits acronyms and snake_case', () => {
    expect(getActionLabel('updatedSSOConfig')).toBe('Updated sso config');
    expect(getActionLabel('changed_login_hours')).toBe('Changed login hours');
  });

  it('handles an empty code', () => {
    expect(getActionLabel('')).toBe('');
  });

  it('humanizes codes that share a name with Object.prototype members', () => {
    expect(getActionLabel('constructor')).toBe('Constructor');
  });
});

describe('getSetupAuditTrailQuery', () => {
  it('filters by an unquoted UTC datetime literal', () => {
    const query = getSetupAuditTrailQuery(30, new Date('2026-11-21T00:00:00.000Z'));
    expect(query).toContain('WHERE CreatedDate >= 2026-10-22T00:00:00Z');
    expect(query).toContain('ORDER BY CreatedDate DESC');
  });

  it('caps the window at the 180 day retention', () => {
    const query = getSetupAuditTrailQuery(1000, new Date('2026-11-21T00:00:00.000Z'));
    expect(query).toContain('CreatedDate >= 2026-05-25T00:00:00Z');
  });

  it('uses at least one day', () => {
    const query = getSetupAuditTrailQuery(0, new Date('2026-11-21T00:00:00.000Z'));
    expect(query).toContain('CreatedDate >= 2026-11-20T00:00:00Z');
  });
});

describe('rows', () => {
  const rows = records.map(toRow);

  it('labels changes made by Salesforce itself', () => {
    expect(rows[1].user).toBe(SYSTEM_USER_LABEL);
  });

  it('tolerates a record without an action', () => {
    const row = toRow({ ...records[0], Action: null });
    expect(row.action).toBe('');
    expect(row.actionCode).toBe('');
  });

  it('keys a user without a username by name rather than as Salesforce', () => {
    const row = toRow({ ...records[0], CreatedBy: { Name: 'Restricted User', Username: null } });
    expect(row.user).toBe('Restricted User');
    expect(row.userKey).toBe('Restricted User');
  });

  it('filters by user, section and text', () => {
    expect(filterRows(rows, { user: 'ada@example.com', section: '', searchText: '' })).toHaveLength(1);
    expect(filterRows(rows, { user: '', section: 'Manage Users', searchText: '' })[0].Id).toBe('2');
    expect(filterRows(rows, { user: '', section: '', searchText: 'rating__c' })[0].Id).toBe('1');
    expect(filterRows(rows, { user: '', section: '', searchText: 'nothing' })).toHaveLength(0);
  });

  it('searches the action label and code, username, delegate user and namespace', () => {
    const search = (searchText: string) => filterRows(rows, { user: '', section: '', searchText }).map(({ Id }) => Id);
    expect(search('permission set assigned')).toEqual(['2']);
    expect(search('PERMSETASSIGN')).toEqual(['2']);
    expect(search('ada@example')).toEqual(['1']);
    expect(search('support')).toEqual(['2']);
    expect(search('  ns ')).toEqual(['2']);
  });

  it('combines filters', () => {
    expect(filterRows(rows, { user: 'ada@example.com', section: 'Manage Users', searchText: '' })).toHaveLength(0);
    expect(filterRows(rows, { user: SYSTEM_USER_LABEL, section: 'Manage Users', searchText: 'sales' })).toHaveLength(1);
  });

  it('counts distinct values', () => {
    expect(getCounts(rows, 'section')).toEqual([
      { value: 'Customize Account', label: 'Customize Account', count: 1 },
      { value: 'Manage Users', label: 'Manage Users', count: 1 },
    ]);
  });

  it('keeps users who share a name apart, labeling them with their username', () => {
    const sameNameRows = [...rows, toRow({ ...records[0], Id: '3', CreatedBy: { Name: 'Ada Admin', Username: 'ada2@example.com' } })];
    expect(getCounts(sameNameRows, 'userKey')).toEqual([
      { value: 'ada@example.com', label: 'Ada Admin (ada@example.com)', count: 1 },
      { value: 'ada2@example.com', label: 'Ada Admin (ada2@example.com)', count: 1 },
      { value: SYSTEM_USER_LABEL, label: SYSTEM_USER_LABEL, count: 1 },
    ]);
    expect(filterRows(sameNameRows, { user: 'ada2@example.com', section: '', searchText: '' }).map(({ Id }) => Id)).toEqual(['3']);
  });

  it('orders counts by frequency then name, skipping blanks', () => {
    const extraRows = [
      ...rows,
      toRow({ ...records[1], Id: '3', Section: 'Manage Users' }),
      toRow({ ...records[1], Id: '4', Section: null }),
      toRow({ ...records[0], Id: '5', Section: 'Apex Class' }),
    ];
    expect(getCounts(extraRows, 'section')).toEqual([
      { value: 'Manage Users', label: 'Manage Users', count: 2 },
      { value: 'Apex Class', label: 'Apex Class', count: 1 },
      { value: 'Customize Account', label: 'Customize Account', count: 1 },
    ]);
  });

  it('builds export records matching the header', () => {
    const [exportRecord] = getExportRecords(rows);
    expect(Object.keys(exportRecord)).toEqual(EXPORT_HEADER);
    expect(exportRecord).toMatchObject({
      User: 'Ada Admin',
      Action: 'Created custom field',
      'Action Code': 'createdCustomField',
    });
  });

  it('keeps a user/section filter only while a row still matches it', () => {
    expect(keepFilterIfPresent(rows, 'userKey', 'ada@example.com')).toBe('ada@example.com');
    expect(keepFilterIfPresent(rows, 'userKey', 'someone@example.com')).toBe(SETUP_AUDIT_TRAIL_ALL);
    expect(keepFilterIfPresent([], 'section', 'Manage Users')).toBe(SETUP_AUDIT_TRAIL_ALL);
    expect(keepFilterIfPresent([], 'section', SETUP_AUDIT_TRAIL_ALL)).toBe(SETUP_AUDIT_TRAIL_ALL);
  });
});

describe('filter combobox items', () => {
  const items = getFilterItems(
    [
      { value: 'ada@example.com', label: 'Ada Admin', count: 1200 },
      { value: 'bo@example.com', label: 'Bo Builder', count: 3 },
    ],
    'All users',
  );

  it('puts the "all" entry first, then each value with its count', () => {
    expect(items.map(({ label }) => label)).toEqual(['All users', 'Ada Admin', 'Bo Builder']);
    expect(items[1]).toMatchObject({
      id: 'ada@example.com',
      label: 'Ada Admin',
      value: 'ada@example.com',
      secondaryLabel: (1200).toLocaleString(),
    });
  });

  it('round-trips between filter state and combobox ids', () => {
    expect(getFilterValue(getFilterItemId(SETUP_AUDIT_TRAIL_ALL))).toBe(SETUP_AUDIT_TRAIL_ALL);
    expect(getFilterValue(getFilterItemId('Ada Admin'))).toBe('Ada Admin');
    expect(getFilterItemId(SETUP_AUDIT_TRAIL_ALL)).toBe(items[0].id);
  });
});
