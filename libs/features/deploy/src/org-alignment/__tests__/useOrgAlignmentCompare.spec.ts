import { ListMetadataResult, SalesforceOrgUi } from '@jetstream/types';
import { act, renderHook } from '@testing-library/react';
import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OrgAlignmentTypeResult } from '../orgAlignmentTypes';
import { getTypesToCompareAgain, MAX_TYPES_COMPARED_IN_PARALLEL, useOrgAlignmentCompare } from '../useOrgAlignmentCompare';

const describeMetadataMock = vi.fn();
const fetchListMetadataForTypeMock = vi.fn();
const retrieveMetadataChunkedMock = vi.fn();

vi.mock('@jetstream/shared/data', () => ({
  describeMetadata: (...args: unknown[]) => describeMetadataMock(...args),
}));

vi.mock('@jetstream/connected-ui', async () => {
  return {
    COMMON_METADATA_TYPES: ['ApexClass', 'Profile'],
    buildDescribeMetadataMap: ({ metadataObjects }: { metadataObjects: { xmlName: string }[] }) =>
      Object.fromEntries(metadataObjects.map((item) => [item.xmlName, item])),
    METADATA_TYPES_TO_OMIT: new Set<string>(),
    getMetadataLabelFromFullName: (type: string) => type,
    fetchListMetadataForType: (...args: unknown[]) => fetchListMetadataForTypeMock(...args),
  };
});

vi.mock('@jetstream/shared/ui-utils', () => ({
  useBrowserNotifications: () => ({ notifyUser: vi.fn() }),
}));

vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return {
    applicationCookieState: atom({ serverUrl: 'https://getjetstream.app' }),
  };
});

vi.mock('../../view-or-compare-metadata/retrieveMetadataChunked', () => ({
  retrieveMetadataChunked: (...args: unknown[]) => retrieveMetadataChunkedMock(...args),
}));

const orgA = { uniqueId: 'org-a', label: 'Dev', username: 'dev@example.com' } as SalesforceOrgUi;
const orgB = { uniqueId: 'org-b', label: 'Prod', username: 'prod@example.com' } as SalesforceOrgUi;

function makeListItem(type: string, fullName: string): ListMetadataResult {
  return {
    type,
    fullName,
    fileName: `${type}/${fullName}`,
    id: '01p000000000001AAA',
    createdById: null,
    createdByName: null,
    createdDate: null,
    lastModifiedById: null,
    lastModifiedByName: null,
    lastModifiedDate: null,
    manageableState: 'unmanaged',
  };
}

describe('useOrgAlignmentCompare', () => {
  beforeEach(() => {
    describeMetadataMock.mockReset();
    fetchListMetadataForTypeMock.mockReset();
    retrieveMetadataChunkedMock.mockReset();

    describeMetadataMock.mockResolvedValue({
      data: {
        metadataObjects: [
          { xmlName: 'ApexClass', inFolder: false, childXmlNames: [] },
          { xmlName: 'NamedCredential', inFolder: false, childXmlNames: [] },
        ],
        organizationNamespace: null,
        partialSaveAllowed: true,
        testRequired: false,
      },
    });
  });

  it('marks uncomparable types without listing/retrieving, set-diffs first, and retrieves only shared candidates', async () => {
    fetchListMetadataForTypeMock.mockImplementation(async (org: SalesforceOrgUi) => {
      if (org.uniqueId === 'org-a') {
        return {
          items: [makeListItem('ApexClass', 'OnlyInA'), makeListItem('ApexClass', 'SharedCls')],
        };
      }
      return {
        items: [makeListItem('ApexClass', 'OnlyInB'), makeListItem('ApexClass', 'SharedCls')],
      };
    });

    retrieveMetadataChunkedMock.mockImplementation(async (org: SalesforceOrgUi) => ({
      zip: new JSZip(),
      fileProperties: [
        {
          type: 'ApexClass',
          fullName: 'SharedCls',
          fileName: 'classes/SharedCls.cls',
          id: '01p000000000001AAA',
          createdById: '',
          createdByName: '',
          createdDate: '',
          lastModifiedById: '',
          lastModifiedByName: '',
          lastModifiedDate: '',
          content: org.uniqueId === 'org-a' ? 'class SharedCls { /* v1 */ }' : 'class SharedCls { /* v2 */ }',
        },
      ],
    }));

    const { result } = renderHook(() => useOrgAlignmentCompare());
    const onComplete = vi.fn();

    await act(async () => {
      await result.current.runComparison({
        sourceOrg: orgA,
        targetOrg: orgB,
        options: {
          selectionMode: 'custom',
          customMetadataTypes: ['ApexClass', 'NamedCredential'],
          includeManaged: false,
        },
        onComplete,
      });
    });

    const namedCred = result.current.typeResults.find(({ type }) => type === 'NamedCredential');
    expect(namedCred?.executionStatus).toBe('uncomparable');
    expect(namedCred?.uncomparableReason).toBeTruthy();

    // NamedCredential must never be passed to listMetadata
    expect(fetchListMetadataForTypeMock).toHaveBeenCalledTimes(2);

    // Retrieve was called ONLY with SharedCls, not OnlyInA or OnlyInB
    expect(retrieveMetadataChunkedMock).toHaveBeenCalledTimes(2);
    expect(retrieveMetadataChunkedMock.mock.calls[0][1].ApexClass.map(({ fullName }: ListMetadataResult) => fullName)).toEqual([
      'SharedCls',
    ]);

    const apexResult = result.current.typeResults.find(({ type }) => type === 'ApexClass');
    expect(apexResult?.executionStatus).toBe('complete');
    expect(apexResult?.counts).toMatchObject({
      onlyInSource: 1,
      onlyInTarget: 1,
      different: 1,
      same: 0,
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('compares profiles last and retrieves them together with the components they refer to', async () => {
    describeMetadataMock.mockResolvedValue({
      data: {
        metadataObjects: [
          { xmlName: 'ApexClass', inFolder: false, childXmlNames: [] },
          { xmlName: 'Profile', inFolder: false, childXmlNames: [] },
        ],
      },
    });
    fetchListMetadataForTypeMock.mockImplementation(async (org: SalesforceOrgUi, { type }: { type: string }) => ({
      items:
        type === 'Profile'
          ? [makeListItem('Profile', 'Admin')]
          : [makeListItem('ApexClass', 'SharedCls'), makeListItem('ApexClass', org.uniqueId === 'org-a' ? 'OnlyInA' : 'OnlyInB')],
    }));
    retrieveMetadataChunkedMock.mockResolvedValue({ zip: new JSZip(), fileProperties: [] });

    const { result } = renderHook(() => useOrgAlignmentCompare());
    await act(async () => {
      await result.current.runComparison({
        sourceOrg: orgA,
        targetOrg: orgB,
        options: {
          selectionMode: 'custom',
          customMetadataTypes: ['Profile', 'ApexClass'],
          includeManaged: false,
        },
      });
    });

    const retrievedTypes = retrieveMetadataChunkedMock.mock.calls.map(([, metadata]) => Object.keys(metadata)[0]);
    expect(retrievedTypes).toEqual(['ApexClass', 'ApexClass', 'Profile', 'Profile']);

    const [sourceOrg, , sourceOptions] = retrieveMetadataChunkedMock.mock.calls[2];
    const [, , targetOptions] = retrieveMetadataChunkedMock.mock.calls[3];
    expect(sourceOrg.uniqueId).toBe('org-a');
    const getCompanionNames = (options: { profileCompanions: Record<string, ListMetadataResult[]> }) =>
      options.profileCompanions.ApexClass.map(({ fullName }) => fullName);
    // Each org is asked for its own classes, including the ones the other org does not have
    expect(getCompanionNames(sourceOptions)).toEqual(['SharedCls', 'OnlyInA']);
    expect(getCompanionNames(targetOptions)).toEqual(['SharedCls', 'OnlyInB']);
  });

  it('fails profiles instead of comparing them when a type they refer to could not be listed', async () => {
    describeMetadataMock.mockResolvedValue({
      data: {
        metadataObjects: [
          { xmlName: 'ApexClass', inFolder: false, childXmlNames: [] },
          { xmlName: 'Profile', inFolder: false, childXmlNames: [] },
        ],
      },
    });
    fetchListMetadataForTypeMock.mockImplementation(async (_org: SalesforceOrgUi, { type }: { type: string }) => {
      if (type === 'ApexClass') {
        throw new Error('Salesforce timeout');
      }
      return { items: [makeListItem('Profile', 'Admin')] };
    });
    retrieveMetadataChunkedMock.mockResolvedValue({ zip: new JSZip(), fileProperties: [] });

    const { result } = renderHook(() => useOrgAlignmentCompare());
    await act(async () => {
      await result.current.runComparison({
        sourceOrg: orgA,
        targetOrg: orgB,
        options: { selectionMode: 'custom', customMetadataTypes: ['Profile'], includeManaged: false },
      });
    });

    expect(retrieveMetadataChunkedMock).not.toHaveBeenCalled();
    expect(result.current.typeResults[0]).toMatchObject({ type: 'Profile', executionStatus: 'error' });
    expect(result.current.typeResults[0].errorMessage).toContain('ApexClass');
  });

  it('ends the run when it is canceled while the orgs are being described', async () => {
    let resolveDescribe: (value: unknown) => void = () => undefined;
    describeMetadataMock.mockReturnValue(new Promise((resolve) => (resolveDescribe = resolve)));

    const { result } = renderHook(() => useOrgAlignmentCompare());
    let runPromise: Promise<void> = Promise.resolve();
    act(() => {
      runPromise = result.current.runComparison({
        sourceOrg: orgA,
        targetOrg: orgB,
        options: { selectionMode: 'custom', customMetadataTypes: ['ApexClass'], includeManaged: false },
      });
    });
    expect(result.current.progress).toMatchObject({ running: true, phase: 'describing' });

    act(() => result.current.cancelComparison());
    await act(async () => {
      resolveDescribe({ data: { metadataObjects: [{ xmlName: 'ApexClass', inFolder: false, childXmlNames: [] }] } });
      await runPromise;
    });

    expect(result.current.progress).toMatchObject({ running: false, phase: 'canceled' });
    expect(fetchListMetadataForTypeMock).not.toHaveBeenCalled();
  });

  it('retrieves a profile that only exists in one org together with the components it refers to when it is opened', async () => {
    describeMetadataMock.mockResolvedValue({
      data: {
        metadataObjects: [
          { xmlName: 'ApexClass', inFolder: false, childXmlNames: [] },
          { xmlName: 'Profile', inFolder: false, childXmlNames: [] },
        ],
      },
    });
    fetchListMetadataForTypeMock.mockImplementation(async (org: SalesforceOrgUi, { type }: { type: string }) => {
      if (type === 'Profile') {
        return { items: org.uniqueId === 'org-a' ? [makeListItem('Profile', 'Sales')] : [] };
      }
      return { items: [makeListItem('ApexClass', 'SharedCls')] };
    });
    retrieveMetadataChunkedMock.mockResolvedValue({ zip: new JSZip(), fileProperties: [] });

    const { result } = renderHook(() => useOrgAlignmentCompare());
    await act(async () => {
      await result.current.runComparison({
        sourceOrg: orgA,
        targetOrg: orgB,
        options: { selectionMode: 'custom', customMetadataTypes: ['Profile'], includeManaged: false },
      });
    });

    // Nothing to compare, the profile is not in both orgs
    expect(retrieveMetadataChunkedMock).not.toHaveBeenCalled();
    const [profile] = result.current.typeResults[0].components;
    expect(profile).toMatchObject({ fullName: 'Sales', status: 'onlyInSource' });

    await act(async () => {
      await result.current.loadComponentFilesOnDemand(profile);
    });

    expect(retrieveMetadataChunkedMock).toHaveBeenCalledTimes(1);
    const [, , options] = retrieveMetadataChunkedMock.mock.calls[0];
    expect(options.profileCompanions.ApexClass.map(({ fullName }: ListMetadataResult) => fullName)).toEqual(['SharedCls']);
  });

  it('compares a few types at a time and leaves profiles until every other type is done', async () => {
    const otherTypes = ['ApexClass', 'ApexPage', 'ApexTrigger', 'Flow', 'Layout'];
    describeMetadataMock.mockResolvedValue({
      data: { metadataObjects: ['Profile', ...otherTypes].map((xmlName) => ({ xmlName, inFolder: false, childXmlNames: [] })) },
    });
    const typesInProgress = new Set<string>();
    const finishedTypes = new Set<string>();
    let mostTypesInProgress = 0;
    let otherTypesFinishedBeforeProfile = 0;
    fetchListMetadataForTypeMock.mockImplementation(async (_org: SalesforceOrgUi, { type }: { type: string }) => {
      if (type === 'Profile') {
        otherTypesFinishedBeforeProfile = finishedTypes.size;
      }
      typesInProgress.add(type);
      mostTypesInProgress = Math.max(mostTypesInProgress, typesInProgress.size);
      await new Promise((resolve) => setTimeout(resolve, 5));
      typesInProgress.delete(type);
      finishedTypes.add(type);
      return { items: [] };
    });

    const { result } = renderHook(() => useOrgAlignmentCompare());
    await act(async () => {
      await result.current.runComparison({
        sourceOrg: orgA,
        targetOrg: orgB,
        options: {
          selectionMode: 'custom',
          customMetadataTypes: ['Profile', ...otherTypes],
          includeManaged: false,
        },
      });
    });

    expect(mostTypesInProgress).toBe(MAX_TYPES_COMPARED_IN_PARALLEL);
    expect(otherTypesFinishedBeforeProfile).toBe(otherTypes.length);
    expect(result.current.typeResults.every(({ executionStatus }) => executionStatus === 'complete')).toBe(true);
    expect(result.current.progress.completedTypes).toBe(otherTypes.length + 1);
  });

  it('captures per-type errors and supports retrying only failed types', async () => {
    let attempt = 0;
    fetchListMetadataForTypeMock.mockImplementation(async () => {
      attempt += 1;
      if (attempt <= 2) {
        throw new Error('Salesforce timeout');
      }
      return { items: [makeListItem('ApexClass', 'Recovered')] };
    });

    retrieveMetadataChunkedMock.mockResolvedValue({
      zip: new JSZip(),
      fileProperties: [
        {
          type: 'ApexClass',
          fullName: 'Recovered',
          fileName: 'classes/Recovered.cls',
          id: '01p000000000001AAA',
          createdById: '',
          createdByName: '',
          createdDate: '',
          lastModifiedById: '',
          lastModifiedByName: '',
          lastModifiedDate: '',
          content: 'same',
        },
      ],
    });

    const { result } = renderHook(() => useOrgAlignmentCompare());

    await act(async () => {
      await result.current.runComparison({
        sourceOrg: orgA,
        targetOrg: orgB,
        options: { selectionMode: 'custom', customMetadataTypes: ['ApexClass'], includeManaged: false },
      });
    });

    expect(result.current.typeResults[0].executionStatus).toBe('error');
    expect(result.current.typeResults[0].errorMessage).toBe('Salesforce timeout');

    await act(async () => {
      await result.current.retryTypes(['ApexClass']);
    });

    expect(result.current.typeResults[0].executionStatus).toBe('complete');
    expect(result.current.typeResults[0].counts.same).toBe(1);
  });
});

describe('results that could not be brought up to date', () => {
  const options = {
    selectionMode: 'custom' as const,
    customMetadataTypes: ['ApexClass'],
    includeManaged: false,
  };
  const makeFile = (fullName: string, content: string) => ({ type: 'ApexClass', fullName, fileName: `classes/${fullName}.cls`, content });

  /** Both orgs have class First and Second, with content that depends on the org */
  function mockDifferentClasses() {
    fetchListMetadataForTypeMock.mockResolvedValue({
      error: null,
      items: [makeListItem('ApexClass', 'First'), makeListItem('ApexClass', 'Second')],
    });
    retrieveMetadataChunkedMock.mockImplementation(async (org: SalesforceOrgUi, metadata: Record<string, ListMetadataResult[]>) => ({
      zip: new JSZip(),
      fileProperties: metadata.ApexClass.map(({ fullName }) => makeFile(fullName, org.uniqueId)),
    }));
  }

  async function renderComparison(onComplete = vi.fn()) {
    const { result } = renderHook(() => useOrgAlignmentCompare());
    await act(async () => {
      await result.current.runComparison({ sourceOrg: orgA, targetOrg: orgB, options, onComplete });
    });
    return result;
  }

  beforeEach(() => {
    describeMetadataMock.mockReset();
    fetchListMetadataForTypeMock.mockReset();
    retrieveMetadataChunkedMock.mockReset();
    describeMetadataMock.mockResolvedValue({
      data: { metadataObjects: [{ xmlName: 'ApexClass', inFolder: false, childXmlNames: [] }] },
    });
  });

  it('fails a type that one org could not list instead of reporting everything as missing from it', async () => {
    fetchListMetadataForTypeMock.mockImplementation(async (org: SalesforceOrgUi) =>
      org.uniqueId === 'org-a' ? { error: null, items: [makeListItem('ApexClass', 'First')] } : { error: 'Request timed out', items: [] },
    );

    const result = await renderComparison();

    expect(result.current.typeResults[0]).toMatchObject({ executionStatus: 'error', components: [], counts: { onlyInSource: 0 } });
    expect(result.current.typeResults[0].errorMessage).toContain('Prod: Request timed out');
  });

  it('drops the previous results of a type when comparing it again fails', async () => {
    mockDifferentClasses();
    const result = await renderComparison();
    expect(result.current.typeResults[0].counts.different).toBe(2);

    fetchListMetadataForTypeMock.mockRejectedValue(new Error('Salesforce timeout'));
    await act(async () => {
      await result.current.retryTypes(['ApexClass']);
    });

    expect(result.current.typeResults[0]).toMatchObject({ executionStatus: 'error', components: [], counts: { different: 0 } });
  });

  it('compares only the deployed components again, without using remembered listings', async () => {
    mockDifferentClasses();
    const result = await renderComparison();
    retrieveMetadataChunkedMock.mockClear();
    fetchListMetadataForTypeMock.mockClear();
    retrieveMetadataChunkedMock.mockResolvedValue({ zip: new JSZip(), fileProperties: [makeFile('First', 'deployed')] });

    await act(async () => {
      await result.current.refreshComponents(new Map([['ApexClass', new Set(['First'])]]));
    });

    expect(fetchListMetadataForTypeMock.mock.calls[0][2]).toMatchObject({ skipRequestCache: true });
    expect(retrieveMetadataChunkedMock.mock.calls[0][1].ApexClass.map(({ fullName }: ListMetadataResult) => fullName)).toEqual(['First']);
    expect(result.current.typeResults[0].components.map(({ fullName, status }) => [fullName, status])).toEqual([
      ['First', 'same'],
      ['Second', 'different'],
    ]);
    expect(result.current.typeResults[0].counts).toMatchObject({ same: 1, different: 1 });
  });

  it('keeps the other results when the deployed components could not be compared again', async () => {
    mockDifferentClasses();
    const result = await renderComparison();
    retrieveMetadataChunkedMock.mockRejectedValue(new Error('Salesforce timeout'));

    await act(async () => {
      await result.current.refreshComponents(new Map([['ApexClass', new Set(['First'])]]));
    });

    expect(result.current.typeResults[0].executionStatus).toBe('complete');
    expect(result.current.typeResults[0].components.map(({ fullName, status }) => [fullName, status])).toEqual([
      ['First', 'uncomparable'],
      ['Second', 'different'],
    ]);
  });

  it('stops offering what was deployed while it is being compared again, and keeps the time of the comparison', async () => {
    mockDifferentClasses();
    const result = await renderComparison();
    const { lastCompletedAt } = result.current;
    let finishRetrieve: () => void = () => undefined;
    retrieveMetadataChunkedMock.mockReturnValue(
      new Promise((resolve) => (finishRetrieve = () => resolve({ zip: new JSZip(), fileProperties: [makeFile('First', 'deployed')] }))),
    );

    let refresh: Promise<unknown> = Promise.resolve();
    await act(async () => {
      refresh = Promise.resolve(result.current.refreshComponents(new Map([['ApexClass', new Set(['First'])]])));
    });
    expect(result.current.typeResults[0].components[0]).toMatchObject({ status: 'uncomparable', isOutdated: true });

    await act(async () => {
      finishRetrieve();
      await refresh;
    });
    expect(result.current.typeResults[0].components[0].status).toBe('same');
    expect(result.current.typeResults[0].components[0].isOutdated).toBeFalsy();
    expect(result.current.lastCompletedAt).toBe(lastCompletedAt);
  });

  it('turns the results around when the orgs are swapped', async () => {
    fetchListMetadataForTypeMock.mockImplementation(async (org: SalesforceOrgUi) => ({
      error: null,
      items: org.uniqueId === 'org-a' ? [makeListItem('ApexClass', 'First')] : [],
    }));
    const result = await renderComparison();

    act(() => result.current.swapOrgs());

    const [component] = result.current.typeResults[0].components;
    expect(component).toMatchObject({ status: 'onlyInTarget', targetItem: { fullName: 'First' } });
    expect(component.sourceItem).toBeUndefined();
    expect(result.current.typeResults[0].counts).toMatchObject({ onlyInSource: 0, onlyInTarget: 1 });
    expect(result.current.activeRun).toMatchObject({ sourceOrg: orgB, targetOrg: orgA });
  });
});

describe('getTypesToCompareAgain', () => {
  const makeTypeResult = (type: string, executionStatus: OrgAlignmentTypeResult['executionStatus']) =>
    ({ type, executionStatus }) as OrgAlignmentTypeResult;

  it('includes the completed parent type and profiles that used the results of a retried type', () => {
    const typeResults = [
      makeTypeResult('CustomField', 'error'),
      makeTypeResult('CustomObject', 'complete'),
      makeTypeResult('Profile', 'complete'),
      makeTypeResult('StaticResource', 'complete'),
    ];
    expect(getTypesToCompareAgain(['CustomField'], typeResults)).toEqual(['CustomObject', 'Profile']);
    expect(getTypesToCompareAgain(['CustomObject'], typeResults)).toEqual(['Profile']);
    expect(getTypesToCompareAgain(['StaticResource'], typeResults)).toEqual([]);
  });
});
