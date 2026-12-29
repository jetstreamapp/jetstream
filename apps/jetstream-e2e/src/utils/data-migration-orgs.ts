import { FakeOrg, fakeDescribe, fakeOrgInfo } from '@jetstream/data-migration-engine/testing';
import { SimulatedOrg } from '@jetstream/test/e2e-utils';

const childRelationship = (childSObject: string, field: string, relationshipName: string) => ({
  childSObject,
  field,
  relationshipName,
  cascadeDelete: false,
  deprecatedAndHidden: false,
});

function buildDescribes() {
  return [
    fakeDescribe(
      'Organization',
      '00D',
      [
        { name: 'Name', nameField: true },
        { name: 'IsSandbox', type: 'boolean' },
      ],
      { createable: false },
    ),
    fakeDescribe('User', '005', [
      { name: 'Name', nameField: true },
      { name: 'Username' },
      { name: 'Email', type: 'email' },
      { name: 'IsActive', type: 'boolean' },
    ]),
    // Read by the page header of every tool
    fakeDescribe('UserPermissionAccess', '', [
      { name: 'PermissionsModifyAllData', type: 'boolean' },
      { name: 'PermissionsModifyMetadata', type: 'boolean' },
    ]),
    fakeDescribe('Region__c', 'a01', [{ name: 'Name', nameField: true }], { label: 'Region' }),
    fakeDescribe(
      'Account',
      '001',
      [
        { name: 'Name', nameField: true, nillable: false },
        { name: 'Industry' },
        { name: 'Phone', type: 'phone' },
        { name: 'BillingCity' },
        { name: 'Region__c', type: 'reference', referenceTo: ['Region__c'] },
        { name: 'OwnerId', type: 'reference', referenceTo: ['User'] },
      ],
      {
        childRelationships: [
          childRelationship('Contact', 'AccountId', 'Contacts'),
          childRelationship('Case', 'AccountId', 'Cases'),
        ] as ReturnType<typeof fakeDescribe>['childRelationships'],
      },
    ),
    fakeDescribe('Contact', '003', [
      { name: 'LastName', nameField: true, nillable: false },
      { name: 'Email', type: 'email' },
      { name: 'External_Id__c', externalId: true, unique: true },
      { name: 'AccountId', type: 'reference', referenceTo: ['Account'] },
    ]),
    fakeDescribe(
      'Warranty__c',
      'a02',
      [
        { name: 'Name', nameField: true },
        { name: 'Account__c', type: 'reference', referenceTo: ['Account'], nillable: false },
      ],
      { label: 'Warranty' },
    ),
    fakeDescribe('Case', '500', [
      { name: 'Subject', nameField: true },
      { name: 'AccountId', type: 'reference', referenceTo: ['Account'] },
    ]),
  ];
}

function buildOrg(orgId: string, label: string, sandboxName: string | null) {
  const isSandbox = !!sandboxName;
  const instanceUrl = isSandbox ? `https://acme--${sandboxName}.sandbox.my.salesforce.com` : 'https://acme.my.salesforce.com';
  const salesforce = new FakeOrg(fakeOrgInfo(orgId, { label, sandboxName, isSandbox, instanceUrl }), buildDescribes());
  salesforce.seed('Organization', [{ Id: orgId, Name: 'Acme', IsSandbox: isSandbox }]);
  const username = `ada@acme.example.com${isSandbox ? `.${sandboxName}` : ''}`;
  salesforce.seed('User', [
    { Id: salesforce.orgInfo.userId, Name: 'Ada Admin', Username: username, Email: 'ada@acme.example.com', IsActive: true },
  ]);
  return new SimulatedOrg(salesforce, { username });
}

/**
 * Two sandboxes and a production org of one company. The names say what is special about a record in the target:
 * "Acme Twice" is there two times, "West" is a region the target calls something else.
 */
export function buildMigrationOrgs() {
  const source = buildOrg('00Dsrc000000001EAA', 'acme-full', 'full');
  const target = buildOrg('00Dtgt000000001EAA', 'acme-uat', 'uat');
  const production = buildOrg('00Dprd000000001EAA', 'acme-production', null);

  const { salesforce: sourceOrg } = source;
  const [northId, westId] = sourceOrg.seed('Region__c', [{ Name: 'North' }, { Name: 'West' }]);
  const OwnerId = sourceOrg.orgInfo.userId;
  const [newAccountId, existingAccountId, twiceAccountId] = sourceOrg.seed('Account', [
    { Name: 'Acme New', Industry: 'Energy', Phone: '555-0101', BillingCity: 'Oslo', Region__c: northId, OwnerId },
    { Name: 'Acme Existing', Industry: 'Retail', Phone: '555-0102', BillingCity: 'Bergen', Region__c: westId, OwnerId },
    { Name: 'Acme Twice', Industry: 'Media', Phone: '555-0103', BillingCity: 'Tromso', Region__c: northId, OwnerId },
  ]);
  sourceOrg.seed('Account', [{ Name: 'Globex', Industry: 'Energy', OwnerId }]);
  sourceOrg.seed('Contact', [
    { LastName: 'Newman', Email: 'newman@example.com', External_Id__c: 'C-1', AccountId: newAccountId },
    { LastName: 'Existing', Email: 'existing.new@example.com', External_Id__c: 'C-2', AccountId: existingAccountId },
    { LastName: 'Twain', Email: 'twain@example.com', External_Id__c: 'C-3', AccountId: twiceAccountId },
  ]);
  sourceOrg.seed('Warranty__c', [{ Name: 'W-100', Account__c: existingAccountId }]);
  sourceOrg.seed('Case', [{ Subject: 'Broken pump', AccountId: newAccountId }]);

  const { salesforce: targetOrg } = target;
  // Long before the test, so none of them can be what a request of the migration created
  const CreatedDate = '2024-01-01T00:00:00.000+0000';
  const [, targetWestId] = targetOrg.seed('Region__c', [
    { Name: 'North', CreatedDate },
    { Name: 'Western territory', CreatedDate },
  ]);
  const [targetExistingAccountId, , twiceInTromsoId] = targetOrg.seed('Account', [
    { Name: 'Acme Existing', Industry: 'Wholesale', Phone: '555-0999', BillingCity: 'Bergen', CreatedDate },
    { Name: 'Acme Twice', Industry: 'Finance', Phone: '555-0900', BillingCity: 'Stavanger', CreatedDate },
    { Name: 'Acme Twice', Industry: 'Media', Phone: '555-0103', BillingCity: 'Tromso', CreatedDate },
  ]);
  targetOrg.seed('Contact', [
    { LastName: 'Existing', Email: 'existing.old@example.com', External_Id__c: 'C-2', AccountId: targetExistingAccountId, CreatedDate },
  ]);

  return { source, target, production, targetIds: { westRegion: targetWestId, twiceInTromso: twiceInTromsoId } };
}

/** The values of the records a migration can change, without the dates and Ids Salesforce sets itself */
export function getTargetRecords({ salesforce }: SimulatedOrg, sobject: string, fieldNames: string[]) {
  return salesforce
    .rows(sobject)
    .map((record) => Object.fromEntries(fieldNames.map((fieldName) => [fieldName, record[fieldName] ?? null])))
    .sort((recordA, recordB) => JSON.stringify(recordA).localeCompare(JSON.stringify(recordB)));
}
