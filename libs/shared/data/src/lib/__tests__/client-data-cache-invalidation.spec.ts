import { SalesforceOrgUi } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { removeCacheItemsForOrg } from '../client-data-cache';
import {
  getDescribeCacheVersion,
  invalidateDescribeCache,
  invalidateMetadataDescribeCache,
  invalidateQueryCache,
} from '../client-data-cache-invalidation';

vi.mock('../client-data-cache', () => ({ removeCacheItemsForOrg: vi.fn() }));

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;
const otherOrg = { uniqueId: 'org-2' } as SalesforceOrgUi;

const DESCRIBE_GLOBAL = 'GET|/api/describe|isTooling=false';
const DESCRIBE_GLOBAL_TOOLING = 'get|/api/describe|isTooling=true';
const ACCOUNT = 'GET|/api/describe/Account|isTooling=false';
const ACCOUNT_TOOLING = 'get|/api/describe/Account|isTooling=true';
const ACCOUNT_CONTACT_RELATION = 'GET|/api/describe/AccountContactRelation|isTooling=false';
const CONTACT = 'GET|/api/describe/Contact|isTooling=false';
const FIELD_PERMISSIONS = 'GET|/api/describe/FieldPermissions|isTooling=false';
const METADATA_DESCRIBE = 'GET|/api/metadata/describe';
const METADATA_LIST = 'POST|/api/metadata/list|typesApexClass';
const QUERY = 'POST|/api/query|isTooling=false|querySELECTIdFROMAccount';
const EXTERNAL_ID_QUERY = 'POST|/api/query|isTooling=false|querySELECTIdNameFROMEntityParticleWHEREIsIdLookuptrueLIMIT2000';
const LAYOUT_QUERY = 'POST|/api/query|isTooling=true|querySELECTIdFROMLayoutWHERELayoutTypeStandardORDERBYName';
const QUERY_MORE = 'GET|/api/query-more|isTooling=false|nextRecordsUrl=/services/data/v66.0/query/01g-2000';
const APEX_COMPLETIONS = 'GET|/api/apex/completions/apex';
const NON_HTTP = '_|processBuilders';

const ALL_KEYS = [
  DESCRIBE_GLOBAL,
  DESCRIBE_GLOBAL_TOOLING,
  ACCOUNT,
  ACCOUNT_TOOLING,
  ACCOUNT_CONTACT_RELATION,
  CONTACT,
  FIELD_PERMISSIONS,
  METADATA_DESCRIBE,
  METADATA_LIST,
  QUERY,
  EXTERNAL_ID_QUERY,
  LAYOUT_QUERY,
  QUERY_MORE,
  APEX_COMPLETIONS,
  NON_HTTP,
];

function getRemovedKeys() {
  const shouldRemove = vi.mocked(removeCacheItemsForOrg).mock.calls[0][1];
  return ALL_KEYS.filter(shouldRemove);
}

beforeEach(() => {
  vi.mocked(removeCacheItemsForOrg).mockReset();
});

describe('invalidateDescribeCache', () => {
  it('drops only what a change to the given objects affects', async () => {
    await invalidateDescribeCache(org, { sobjects: ['Account'] });

    expect(vi.mocked(removeCacheItemsForOrg).mock.calls[0][0]).toBe(org);
    expect(getRemovedKeys()).toEqual([
      DESCRIBE_GLOBAL,
      DESCRIBE_GLOBAL_TOOLING,
      ACCOUNT,
      ACCOUNT_TOOLING,
      FIELD_PERMISSIONS,
      EXTERNAL_ID_QUERY,
      LAYOUT_QUERY,
    ]);
  });

  it('matches object names regardless of case', async () => {
    await invalidateDescribeCache(org, { sobjects: ['aCCOUNT'] });

    expect(getRemovedKeys()).toEqual([
      DESCRIBE_GLOBAL,
      DESCRIBE_GLOBAL_TOOLING,
      ACCOUNT,
      ACCOUNT_TOOLING,
      FIELD_PERMISSIONS,
      EXTERNAL_ID_QUERY,
      LAYOUT_QUERY,
    ]);
  });

  it.each([
    { sobject: 'Activity', expected: ['Task', 'Event'] },
    { sobject: 'Task', expected: ['Task', 'Event'] },
    { sobject: 'Contact', expected: ['Contact', 'Account'] },
  ])('drops the objects that share the custom fields of $sobject', async ({ sobject, expected }) => {
    await invalidateDescribeCache(org, { sobjects: [sobject] });

    const shouldRemove = vi.mocked(removeCacheItemsForOrg).mock.calls[0][1];
    const getKey = (name: string) => `GET|/api/describe/${name}|isTooling=false`;
    expect(['Task', 'Event', 'Contact', 'Account', 'Lead'].filter((name) => shouldRemove(getKey(name))).sort()).toEqual(expected.sort());
  });

  it('drops every describe, and nothing else, without objects', async () => {
    await invalidateDescribeCache(org);

    expect(getRemovedKeys()).toEqual([
      DESCRIBE_GLOBAL,
      DESCRIBE_GLOBAL_TOOLING,
      ACCOUNT,
      ACCOUNT_TOOLING,
      ACCOUNT_CONTACT_RELATION,
      CONTACT,
      FIELD_PERMISSIONS,
      EXTERNAL_ID_QUERY,
      LAYOUT_QUERY,
    ]);
  });
});

describe('getDescribeCacheVersion', () => {
  it('changes for the invalidated org only', async () => {
    const version = getDescribeCacheVersion(org);
    const otherVersion = getDescribeCacheVersion(otherOrg);

    await invalidateDescribeCache(org);

    expect(getDescribeCacheVersion(org)).not.toBe(version);
    expect(getDescribeCacheVersion(otherOrg)).toBe(otherVersion);
  });

  it('does not change until the entries are removed', async () => {
    let finishRemoval: () => void = () => undefined;
    vi.mocked(removeCacheItemsForOrg).mockReturnValue(new Promise<void>((resolve) => (finishRemoval = resolve)));
    const version = getDescribeCacheVersion(org);

    const invalidation = invalidateDescribeCache(org);
    expect(getDescribeCacheVersion(org)).toBe(version);

    finishRemoval();
    await invalidation;
    expect(getDescribeCacheVersion(org)).not.toBe(version);
  });
});

it('invalidateMetadataDescribeCache drops only the metadata types', async () => {
  await invalidateMetadataDescribeCache(org);
  expect(getRemovedKeys()).toEqual([METADATA_DESCRIBE]);
});

it('invalidateQueryCache drops every page of every query', async () => {
  await invalidateQueryCache(org);
  expect(getRemovedKeys()).toEqual([QUERY, EXTERNAL_ID_QUERY, LAYOUT_QUERY, QUERY_MORE]);
});
