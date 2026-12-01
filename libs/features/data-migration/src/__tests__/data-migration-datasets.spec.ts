import type { DescribeSObjectResult, Field } from '@jetstream/types';
import { describe, expect, it } from 'vitest';
import {
  buildIdMap,
  buildMigrationDatasets,
  buildMigrationPlan,
  getDefaultSettings,
  getMatchRequests,
  idMapToCsv,
} from '../data-migration-datasets';
import type { MigrationData, MigrationMatches, MigrationObjectData, MigrationSettings } from '../data-migration-types';

function field(overrides: Partial<Field> & { name: string }): Field {
  return {
    label: overrides.name,
    type: 'string',
    createable: true,
    updateable: true,
    nillable: true,
    filterable: true,
    ...overrides,
  } as Field;
}

function describeResult(name: string, fields: Field[], recordTypeInfos: any[] = []): DescribeSObjectResult {
  return { name, label: name, fields, recordTypeInfos, childRelationships: [] } as unknown as DescribeSObjectResult;
}

const accountDescribe = describeResult('Account', [
  field({ name: 'Id', type: 'id', createable: false, updateable: false }),
  field({ name: 'Name', nameField: true }),
  field({ name: 'External_Id__c', externalId: true }),
  field({ name: 'OwnerId', type: 'reference', referenceTo: ['User'] }),
  field({ name: 'ParentId', type: 'reference', referenceTo: ['Account'] }),
  field({ name: 'Industry__c', type: 'reference', referenceTo: ['Industry__c'] }),
]);

const contactDescribe = describeResult('Contact', [
  field({ name: 'Id', type: 'id', createable: false, updateable: false }),
  field({ name: 'LastName' }),
  field({ name: 'AccountId', type: 'reference', referenceTo: ['Account'] }),
  field({ name: 'Master__c', type: 'reference', referenceTo: ['Account'], updateable: false }),
]);

function accountObject(records: Record<string, any>[]): MigrationObjectData {
  return { sobject: 'Account', kind: 'root', sourceDescribe: accountDescribe, targetDescribe: accountDescribe, records };
}

function contactObject(records: Record<string, any>[]): MigrationObjectData {
  return { sobject: 'Contact', kind: 'child', sourceDescribe: contactDescribe, targetDescribe: contactDescribe, records };
}

function migrationData(objects: MigrationObjectData[], overrides: Partial<MigrationData> = {}): MigrationData {
  return {
    objects,
    referenceGroups: [],
    userMaps: { matches: {}, fallbackUserId: '005FALLBACK' },
    totalRecords: objects.reduce((count, { records }) => count + records.length, 0),
    ...overrides,
  };
}

const NO_MATCHES: MigrationMatches = { targetIdsBySourceId: {} };

function settingsFor(data: MigrationData, change: (settings: MigrationSettings) => void = () => undefined) {
  const settings = structuredClone(getDefaultSettings(data));
  change(settings);
  return settings;
}

function getRow(result: ReturnType<typeof buildMigrationDatasets>, worksheet: string, index = 0) {
  return result.datasets.find((dataset) => dataset.worksheet === worksheet)?.data[index];
}

describe('buildMigrationDatasets - creating records', () => {
  it('links children to the parents created in the same migration', () => {
    const data = migrationData([
      accountObject([{ Id: '001A', Name: 'Acme' }]),
      contactObject([{ Id: '003A', LastName: 'Smith', AccountId: '001A' }]),
    ]);
    const result = buildMigrationDatasets(data, settingsFor(data), NO_MATCHES);

    expect(getRow(result, 'Account')).toEqual({ 'Reference Id': 'r1', Name: 'Acme' });
    expect(getRow(result, 'Contact')).toEqual({ 'Reference Id': 'r2', LastName: 'Smith', AccountId: '{r1}' });
    expect(result.recordPlans.map(({ action }) => action)).toEqual(['create', 'create']);
    // The preview shows who the new parent is, rather than an internal reference
    expect(result.planByRefId.r2.values.AccountId).toBe('New record: Acme');
  });

  it('remaps owners, and falls back to the running user with a warning', () => {
    const data = migrationData(
      [
        accountObject([
          { Id: '001A', Name: 'Matched', OwnerId: '005SOURCE1' },
          { Id: '001B', Name: 'Unmatched', OwnerId: '005SOURCE2' },
        ]),
      ],
      { userMaps: { matches: { '005SOURCE1': '005TARGET1' }, fallbackUserId: '005FALLBACK' } },
    );
    const result = buildMigrationDatasets(data, settingsFor(data), NO_MATCHES);

    expect(getRow(result, 'Account', 0)?.OwnerId).toBe('005TARGET1');
    expect(getRow(result, 'Account', 1)?.OwnerId).toBe('005FALLBACK');
    expect(result.warnings).toEqual([expect.objectContaining({ code: 'USER_FALLBACK', count: 1 })]);
  });

  it('does not copy the fields the user excluded', () => {
    const data = migrationData([accountObject([{ Id: '001A', Name: 'Acme', External_Id__c: 'EXT-1' }])]);
    const settings = settingsFor(data, (draft) => {
      draft.objects.Account = { ...draft.objects.Account, excludedFields: ['External_Id__c'] };
    });
    const result = buildMigrationDatasets(data, settings, NO_MATCHES);

    expect(getRow(result, 'Account')).toEqual({ 'Reference Id': 'r1', Name: 'Acme' });
    expect(result.summaries[0].copiedFieldCount).toBe(accountDescribe.fields.length - 2);
  });

  it('breaks a loop of records that point at each other', () => {
    const data = migrationData([
      accountObject([
        { Id: '001A', Name: 'A', ParentId: '001B' },
        { Id: '001B', Name: 'B', ParentId: '001A' },
      ]),
    ]);
    const result = buildMigrationDatasets(data, settingsFor(data), NO_MATCHES);
    const parentValues = result.datasets[0].data.map((row) => row.ParentId).filter(Boolean);

    expect(parentValues).toHaveLength(1);
    expect(result.warnings).toEqual([expect.objectContaining({ code: 'CYCLE_BROKEN' })]);
  });
});

describe('buildMigrationDatasets - records that already exist in the target', () => {
  const data = migrationData([
    accountObject([
      { Id: '001A', Name: 'Acme', External_Id__c: 'EXT-1' },
      { Id: '001B', Name: 'New Co', External_Id__c: 'EXT-2' },
    ]),
    contactObject([{ Id: '003A', LastName: 'Smith', AccountId: '001A', Master__c: '001A' }]),
  ]);
  const matches: MigrationMatches = { targetIdsBySourceId: { '001A': ['001TARGET'] } };

  it('updates a matched record and creates the rest', () => {
    const settings = settingsFor(data, (draft) => {
      draft.objects.Account = { ...draft.objects.Account, matchField: 'External_Id__c' };
    });
    const result = buildMigrationDatasets(data, settings, matches);

    expect(getRow(result, 'Account (update)')).toEqual({ 'Reference Id': 'r1', Id: '001TARGET', Name: 'Acme', External_Id__c: 'EXT-1' });
    expect(getRow(result, 'Account')).toEqual({ 'Reference Id': 'r2', Name: 'New Co', External_Id__c: 'EXT-2' });
    // The child points straight at the existing record, no reference to a new record is needed
    expect(getRow(result, 'Contact')?.AccountId).toBe('001TARGET');
    expect(result.summaries[0].actionCounts).toMatchObject({ create: 1, update: 1 });
  });

  it('leaves a matched record untouched when asked to only link to it', () => {
    const settings = settingsFor(data, (draft) => {
      draft.objects.Account = { ...draft.objects.Account, matchField: 'External_Id__c', onMatch: 'useExisting' };
    });
    const result = buildMigrationDatasets(data, settings, matches);

    expect(result.datasets.find(({ worksheet }) => worksheet === 'Account (update)')).toBeUndefined();
    expect(result.recordPlans[0]).toMatchObject({ action: 'useExisting', targetId: '001TARGET', refId: null });
    expect(getRow(result, 'Contact')?.AccountId).toBe('001TARGET');
  });

  it('ignores matches when the object is set to always create', () => {
    const result = buildMigrationDatasets(data, settingsFor(data), matches);
    expect(result.recordPlans.filter(({ sobject }) => sobject === 'Account').map(({ action }) => action)).toEqual(['create', 'create']);
  });

  it('never updates a field that cannot be changed after creation', () => {
    const contactData = migrationData([contactObject([{ Id: '003A', LastName: 'Smith', Master__c: '001X' }])], {
      referenceGroups: [],
    });
    const settings = settingsFor(contactData, (draft) => {
      draft.objects.Contact = { ...draft.objects.Contact, matchField: 'LastName' };
    });
    const result = buildMigrationDatasets(contactData, settings, { targetIdsBySourceId: { '003A': ['003TARGET'] } });

    expect(getRow(result, 'Contact (update)')).toEqual({ 'Reference Id': 'r1', Id: '003TARGET', LastName: 'Smith' });
  });

  it('leaves an ambiguous record out until the user decides, and honors each decision', () => {
    const ambiguous: MigrationMatches = { targetIdsBySourceId: { '001A': ['001T1', '001T2'] } };
    const withMatching = (change: (settings: MigrationSettings) => void = () => undefined) =>
      settingsFor(data, (draft) => {
        draft.objects.Account = { ...draft.objects.Account, matchField: 'External_Id__c' };
        change(draft);
      });

    const undecided = buildMigrationDatasets(data, withMatching(), ambiguous);
    expect(undecided.recordPlans[0]).toMatchObject({ action: 'unresolved', refId: null, candidateTargetIds: ['001T1', '001T2'] });
    expect(undecided.warnings).toContainEqual(expect.objectContaining({ code: 'AMBIGUOUS_MATCH' }));
    // Nothing can link to a record that is not being written
    expect(getRow(undecided, 'Contact')?.AccountId).toBeUndefined();

    const picked = buildMigrationDatasets(
      data,
      withMatching((draft) => {
        draft.resolutions['001A'] = { type: 'target', targetId: '001T2' };
      }),
      ambiguous,
    );
    expect(picked.recordPlans[0]).toMatchObject({ action: 'update', targetId: '001T2' });
    expect(getRow(picked, 'Contact')?.AccountId).toBe('001T2');

    const created = buildMigrationDatasets(
      data,
      withMatching((draft) => {
        draft.resolutions['001A'] = { type: 'create' };
      }),
      ambiguous,
    );
    expect(created.recordPlans[0].action).toBe('create');

    const skipped = buildMigrationDatasets(
      data,
      withMatching((draft) => {
        draft.resolutions['001A'] = { type: 'skip' };
      }),
      ambiguous,
    );
    expect(skipped.recordPlans[0]).toMatchObject({ action: 'skip', refId: null });
  });

  it('drops a decision once the match settings it was made against have changed', () => {
    const ambiguous: MigrationMatches = { targetIdsBySourceId: { '001A': ['001T1', '001T2'] } };
    const decided = (matchField: string | null, resolution: MigrationSettings['resolutions'][string]) =>
      settingsFor(data, (draft) => {
        draft.objects.Account = { ...draft.objects.Account, matchField };
        draft.resolutions['001A'] = resolution;
      });

    // Matching was turned off afterwards: the record is created, never written onto the target chosen earlier
    const matchingOff = buildMigrationDatasets(data, decided(null, { type: 'target', targetId: '001T2' }), ambiguous);
    expect(matchingOff.recordPlans[0]).toMatchObject({ action: 'create', targetId: null });

    // A different match field now finds one record: it wins over the stale decisions
    const single: MigrationMatches = { targetIdsBySourceId: { '001A': ['001TARGET'] } };
    ['skip' as const, 'create' as const].forEach((type) => {
      const result = buildMigrationDatasets(data, decided('External_Id__c', { type }), single);
      expect(result.recordPlans[0]).toMatchObject({ action: 'update', targetId: '001TARGET' });
    });

    // The chosen target is no longer one of the candidates, so the record needs a decision again
    const otherCandidates: MigrationMatches = { targetIdsBySourceId: { '001A': ['001T3', '001T4'] } };
    const stale = buildMigrationDatasets(data, decided('External_Id__c', { type: 'target', targetId: '001T2' }), otherCandidates);
    expect(stale.recordPlans[0]).toMatchObject({ action: 'unresolved', targetId: null });
  });
});

describe('buildMigrationDatasets - several records matching one target', () => {
  const data = migrationData([
    accountObject([
      { Id: '001A', Name: 'Acme', External_Id__c: 'EXT-1' },
      { Id: '001B', Name: 'Acme', External_Id__c: 'EXT-2' },
    ]),
    contactObject([{ Id: '003A', LastName: 'Smith', AccountId: '001B' }]),
  ]);
  const sharedTarget: MigrationMatches = { targetIdsBySourceId: { '001A': ['001TARGET'], '001B': ['001TARGET'] } };
  const matchByName = (onMatch: 'update' | 'useExisting', resolutions: MigrationSettings['resolutions'] = {}) =>
    settingsFor(data, (draft) => {
      draft.objects.Account = { ...draft.objects.Account, matchField: 'Name', onMatch };
      draft.resolutions = resolutions;
    });

  it('never lets two records update the same target without a decision', () => {
    const result = buildMigrationDatasets(data, matchByName('update'), sharedTarget);

    expect(result.recordPlans.slice(0, 2)).toEqual([
      expect.objectContaining({ action: 'unresolved', needsDecision: true, refId: null }),
      expect.objectContaining({ action: 'unresolved', needsDecision: true, refId: null }),
    ]);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'SHARED_TARGET', count: 2 }));
    expect(result.datasets.find(({ worksheet }) => worksheet === 'Account (update)')).toBeUndefined();
  });

  it('writes the target once when the user picks the record that updates it', () => {
    const result = buildMigrationDatasets(
      data,
      matchByName('update', { '001A': { type: 'target', targetId: '001TARGET' }, '001B': { type: 'create' } }),
      sharedTarget,
    );

    expect(result.recordPlans.slice(0, 2).map(({ action }) => action)).toEqual(['update', 'create']);
    expect(result.datasets.find(({ worksheet }) => worksheet === 'Account (update)')?.data).toHaveLength(1);
    expect(getRow(result, 'Contact')?.AccountId).toBe('{r2}');
  });

  it('keeps the second record out when both are pointed at the same target', () => {
    const result = buildMigrationDatasets(
      data,
      matchByName('update', { '001A': { type: 'target', targetId: '001TARGET' }, '001B': { type: 'target', targetId: '001TARGET' } }),
      sharedTarget,
    );

    expect(result.recordPlans.slice(0, 2).map(({ action }) => action)).toEqual(['update', 'unresolved']);
  });

  it('lets several records link to one existing record, since nothing is written to it', () => {
    const result = buildMigrationDatasets(data, matchByName('useExisting'), sharedTarget);

    expect(result.recordPlans.slice(0, 2)).toEqual([
      expect.objectContaining({ action: 'useExisting', targetId: '001TARGET', needsDecision: false }),
      expect.objectContaining({ action: 'useExisting', targetId: '001TARGET', needsDecision: false }),
    ]);
    expect(getRow(result, 'Contact')?.AccountId).toBe('001TARGET');
  });
});

describe('buildMigrationDatasets - lookups to records that are not migrated', () => {
  const industryGroup = {
    sobject: 'Industry__c',
    label: 'Industry',
    existsInTarget: true,
    nameField: 'Name',
    matchFieldOptions: [field({ name: 'Name', nameField: true })],
    records: [{ Id: 'a01SOURCE', Name: 'Technology' }],
    usedBy: [{ sobject: 'Account', fieldName: 'Industry__c', recordCount: 1 }],
  };
  const data = migrationData([accountObject([{ Id: '001A', Name: 'Acme', Industry__c: 'a01SOURCE' }])], {
    referenceGroups: [industryGroup],
  });

  it('matches by name by default, and re-points the lookup at the target record', () => {
    const settings = settingsFor(data);
    expect(settings.referenceMatchFields).toEqual({ Industry__c: 'Name' });
    expect(getMatchRequests(data, settings)).toEqual([expect.objectContaining({ sobject: 'Industry__c' })]);

    const result = buildMigrationDatasets(data, settings, { targetIdsBySourceId: { a01SOURCE: ['a01TARGET'] } });
    expect(getRow(result, 'Account')?.Industry__c).toBe('a01TARGET');
    expect(result.warnings).toEqual([]);
  });

  it('leaves the lookup empty and reports it when nothing matches', () => {
    const result = buildMigrationDatasets(data, settingsFor(data), NO_MATCHES);
    expect(getRow(result, 'Account')?.Industry__c).toBeUndefined();
    expect(result.warnings).toEqual([expect.objectContaining({ code: 'LOOKUP_DROPPED', fieldName: 'Industry__c' })]);
    expect(result.referencePlans).toEqual([expect.objectContaining({ sourceId: 'a01SOURCE', targetId: null })]);
  });

  it('does not guess between several matches, but uses the record the user provides', () => {
    const ambiguous: MigrationMatches = { targetIdsBySourceId: { a01SOURCE: ['a01T1', 'a01T2'] } };
    expect(getRow(buildMigrationDatasets(data, settingsFor(data), ambiguous), 'Account')?.Industry__c).toBeUndefined();

    const settings = settingsFor(data, (draft) => {
      draft.resolutions.a01SOURCE = { type: 'target', targetId: 'a01CHOSEN' };
    });
    expect(getRow(buildMigrationDatasets(data, settings, ambiguous), 'Account')?.Industry__c).toBe('a01CHOSEN');
  });

  it('does not match at all when matching is turned off for the object', () => {
    const settings = settingsFor(data, (draft) => {
      draft.referenceMatchFields.Industry__c = null;
    });
    expect(getMatchRequests(data, settings)).toEqual([]);
    const result = buildMigrationDatasets(data, settings, { targetIdsBySourceId: { a01SOURCE: ['a01TARGET'] } });
    expect(getRow(result, 'Account')?.Industry__c).toBeUndefined();
  });
});

describe('buildMigrationPlan', () => {
  const data = migrationData([
    accountObject([
      { Id: '001A', Name: 'Acme', External_Id__c: 'EXT-1' },
      { Id: '001B', Name: 'New Co', External_Id__c: 'EXT-2' },
    ]),
    contactObject([{ Id: '003A', LastName: 'Smith', AccountId: '001B' }]),
  ]);
  const settings = settingsFor(data, (draft) => {
    draft.objects.Account = { ...draft.objects.Account, matchField: 'External_Id__c' };
  });
  const plan = buildMigrationPlan(data, settings, { targetIdsBySourceId: { '001A': ['001TARGET'] } }, '60.0');
  const compositeRequests = plan.graph.requests.flatMap(({ data: graphs }) =>
    graphs.flatMap(({ compositeRequest }) => compositeRequest ?? []),
  );

  it('produces a valid graph that updates by Id and creates the rest', () => {
    expect(plan.graph.errors).toEqual([]);
    expect(plan.errors).toEqual([]);
    expect(plan.writeCount).toBe(3);

    const update = compositeRequests.find(({ method }) => method === 'PATCH');
    expect(update?.url).toMatch(/\/sobjects\/Account\/001TARGET$/);
    // Salesforce rejects an update that repeats the Id in the body
    expect(update?.body).toEqual({ Name: 'Acme', External_Id__c: 'EXT-1' });

    const contact = compositeRequests.find(({ url }) => url.endsWith('/sobjects/Contact'));
    expect(contact?.body).toEqual({ LastName: 'Smith', AccountId: '@{r2.id}' });
  });

  it('builds an Id map that covers created, updated and linked records', () => {
    const [request] = plan.graph.requests;
    const withResults = {
      ...request,
      recordWithResponseByRefId: Object.fromEntries(
        Object.entries(request.recordWithResponseByRefId).map(([refId, record]) => [
          refId,
          {
            ...record,
            response:
              refId === 'r1'
                ? { httpStatusCode: 204, referenceId: refId, body: null }
                : refId === 'r2'
                  ? { httpStatusCode: 201, referenceId: refId, body: { id: '001NEW', success: true } }
                  : { httpStatusCode: 400, referenceId: refId, body: [{ message: 'Required field missing' }] },
          },
        ]),
      ),
    };
    const idMap = buildIdMap([withResults as any], plan);

    expect(idMap).toEqual([
      expect.objectContaining({ sourceId: '001A', action: 'update', targetId: '001TARGET', success: true }),
      expect.objectContaining({ sourceId: '001B', action: 'create', targetId: '001NEW', success: true }),
      expect.objectContaining({ sourceId: '003A', success: false, error: 'Required field missing' }),
    ]);
    const [header, firstRow] = idMapToCsv(idMap).split('\n');
    expect(header).toBe('Object,Name,Action,Source Id,Target Id,Status,Error');
    expect(firstRow).toBe('Account,Acme,Update existing,001A,001TARGET,Success,');
  });

  it('explains a group of linked records that is too large in terms of the records', () => {
    const contacts = Array.from({ length: 500 }, (_unused, index) => ({
      Id: `003${index}`,
      LastName: `Contact ${index}`,
      AccountId: '001A',
    }));
    const largeData = migrationData([accountObject([{ Id: '001A', Name: 'Acme' }]), contactObject(contacts)]);

    const blocked = buildMigrationPlan(largeData, settingsFor(largeData), NO_MATCHES, '60.0');
    expect(blocked.errors).toHaveLength(1);
    expect(blocked.errors[0]).toContain('501 records (1 Account, 500 Contact) are linked to each other');
    expect(blocked.errors[0]).not.toContain('Reference Id');

    // Matching the shared parent to an existing record means the children no longer depend on it being created
    const matchedParent = settingsFor(largeData, (draft) => {
      draft.objects.Account = { ...draft.objects.Account, matchField: 'Name' };
    });
    const allowed = buildMigrationPlan(largeData, matchedParent, { targetIdsBySourceId: { '001A': ['001TARGET'] } }, '60.0');
    expect(allowed.errors).toEqual([]);
  });
});
