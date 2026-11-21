import { SetupAuditTrailRecord } from '../setup-audit-trail.types';
import {
  filterRows,
  getActionLabel,
  getCounts,
  getExportRecords,
  getSetupAuditTrailQuery,
  SYSTEM_USER_LABEL,
  toRow,
} from '../setup-audit-trail.utils';

const records: SetupAuditTrailRecord[] = [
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
});

describe('rows', () => {
  const rows = records.map(toRow);

  it('labels changes made by Salesforce itself', () => {
    expect(rows[1].user).toBe(SYSTEM_USER_LABEL);
  });

  it('filters by user, section and text', () => {
    expect(filterRows(rows, { user: 'Ada Admin', section: '', searchText: '' })).toHaveLength(1);
    expect(filterRows(rows, { user: '', section: 'Manage Users', searchText: '' })[0].Id).toBe('2');
    expect(filterRows(rows, { user: '', section: '', searchText: 'rating__c' })[0].Id).toBe('1');
    expect(filterRows(rows, { user: '', section: '', searchText: 'nothing' })).toHaveLength(0);
  });

  it('counts distinct values', () => {
    expect(getCounts(rows, 'section')).toEqual([
      { value: 'Customize Account', count: 1 },
      { value: 'Manage Users', count: 1 },
    ]);
  });

  it('builds export records matching the header', () => {
    expect(getExportRecords(rows)[0]).toMatchObject({
      User: 'Ada Admin',
      Action: 'Created custom field',
      'Action Code': 'createdCustomField',
    });
  });
});
