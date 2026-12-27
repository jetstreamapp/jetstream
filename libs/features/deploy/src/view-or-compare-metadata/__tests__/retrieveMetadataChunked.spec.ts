import { getPackageXml, retrieveMetadataFromListMetadata } from '@jetstream/shared/data';
import { pollRetrieveMetadataResultsUntilDone } from '@jetstream/shared/ui-utils';
import { ListMetadataResult, SalesforceOrgUi } from '@jetstream/types';
import JSZip from 'jszip';
import { describe, expect, it, vi } from 'vitest';
import { MAX_PROFILE_COMPANIONS_WITH_FILES, PROFILE_RETRIEVE_CHUNK_SIZE } from '../profileRetrieve';
import { getRetrieveRequests, PROFILES_WITH_TOO_MANY_COMPONENTS_ERROR_MESSAGE, retrieveMetadataChunked } from '../retrieveMetadataChunked';
import { FilePropertiesWithContent } from '../viewOrCompareMetadataTypes';

vi.mock('@jetstream/shared/data', () => ({
  getPackageXml: vi.fn(),
  retrieveMetadataFromListMetadata: vi.fn(),
}));

vi.mock('@jetstream/shared/ui-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/ui-utils')>()),
  pollRetrieveMetadataResultsUntilDone: vi.fn(),
}));

function makeListItems(type: string, count: number): ListMetadataResult[] {
  return Array.from(
    { length: count },
    (_, i) => ({ type, fullName: `${type}${i}`, fileName: `${type}/${type}${i}` }) as ListMetadataResult,
  );
}

describe('getRetrieveRequests', () => {
  it('keeps a selection that fits in one request as a single retrieve', () => {
    const selectedMetadata = { ApexClass: makeListItems('ApexClass', 300), Profile: makeListItems('Profile', 20) };

    const requests = getRetrieveRequests(selectedMetadata);

    expect(requests).toEqual([{ components: selectedMetadata }]);
  });

  it('retrieves profiles together with every selected component they refer to when the selection is split', () => {
    const selectedMetadata = {
      ApexClass: makeListItems('ApexClass', 300),
      CustomField: makeListItems('CustomField', 300),
      Profile: makeListItems('Profile', PROFILE_RETRIEVE_CHUNK_SIZE + 10),
      StaticResource: makeListItems('StaticResource', 5),
    };

    const requests = getRetrieveRequests(selectedMetadata);
    const profileRequests = requests.filter(({ components }) => components.Profile);

    expect(profileRequests.map(({ components }) => components.Profile.length)).toEqual([PROFILE_RETRIEVE_CHUNK_SIZE, 10]);
    for (const { components, includeFile } of profileRequests) {
      expect(components.ApexClass).toHaveLength(300);
      expect(components.CustomField).toHaveLength(300);
      // Profiles do not refer to static resources
      expect(components.StaticResource).toBeUndefined();
      // The companions are returned by their own requests
      expect(includeFile?.({ type: 'ApexClass' } as FilePropertiesWithContent)).toBe(false);
      expect(includeFile?.({ type: 'Profile' } as FilePropertiesWithContent)).toBe(true);
    }

    const otherRequests = requests.filter(({ components }) => !components.Profile);
    expect(otherRequests.every(({ includeFile }) => !includeFile)).toBe(true);
    const countOf = (type: string) => otherRequests.reduce((total, { components }) => total + (components[type]?.length ?? 0), 0);
    expect(countOf('ApexClass')).toBe(300);
    expect(countOf('CustomField')).toBe(300);
    expect(countOf('StaticResource')).toBe(5);
  });

  it('splits a selection without profiles, or with nothing a profile refers to, by size alone', () => {
    const withoutProfiles = { ApexClass: makeListItems('ApexClass', 300), CustomField: makeListItems('CustomField', 300) };
    expect(getRetrieveRequests(withoutProfiles).map(({ components }) => Object.keys(components))).toEqual([['ApexClass'], ['CustomField']]);

    const nothingReferenced = { Profile: makeListItems('Profile', 300), StaticResource: makeListItems('StaticResource', 300) };
    expect(getRetrieveRequests(nothingReferenced).map(({ components }) => Object.keys(components))).toEqual([
      ['Profile'],
      ['StaticResource'],
    ]);
  });

  it('refuses to retrieve profiles incompletely when too many components are selected alongside them', () => {
    const selectedMetadata = {
      ApexClass: makeListItems('ApexClass', MAX_PROFILE_COMPANIONS_WITH_FILES + 1),
      Profile: makeListItems('Profile', 1),
    };

    expect(() => getRetrieveRequests(selectedMetadata)).toThrow(PROFILES_WITH_TOO_MANY_COMPONENTS_ERROR_MESSAGE);
  });

  it('adds the given profile companions to every profile request, even when the selection fits in one', () => {
    const profileCompanions = { ApexClass: makeListItems('ApexClass', 2) };

    const requests = getRetrieveRequests({ Profile: makeListItems('Profile', 3) }, { maxComponentsPerChunk: 2, profileCompanions });
    expect(requests.map(({ components }) => [components.ApexClass.length, components.Profile.length])).toEqual([
      [2, 2],
      [2, 1],
    ]);
    expect(requests.every(({ includeFile }) => includeFile?.({ type: 'ApexClass' } as FilePropertiesWithContent) === false)).toBe(true);

    const [singleRequest] = getRetrieveRequests({ Profile: makeListItems('Profile', 1) }, { profileCompanions });
    expect(Object.keys(singleRequest.components).sort()).toEqual(['ApexClass', 'Profile']);
  });

  it('builds the same profile requests from given companions as from companions in the selection', () => {
    const companions = { ApexClass: makeListItems('ApexClass', 2) };
    const profiles = makeListItems('Profile', PROFILE_RETRIEVE_CHUNK_SIZE + 10);
    const maxComponentsPerChunk = PROFILE_RETRIEVE_CHUNK_SIZE;

    const getProfileRequests = (requests: ReturnType<typeof getRetrieveRequests>) =>
      requests.filter(({ components }) => components.Profile).map(({ components }) => components);
    const fromSelection = getProfileRequests(getRetrieveRequests({ ...companions, Profile: profiles }, { maxComponentsPerChunk }));
    const fromOption = getProfileRequests(
      getRetrieveRequests({ Profile: profiles }, { maxComponentsPerChunk, profileCompanions: companions }),
    );

    expect(fromOption).toEqual(fromSelection);
  });
});

describe('retrieveMetadataChunked', () => {
  it('leaves the files retrieved only to complete the profiles out of the zip', async () => {
    const chunkZip = new JSZip();
    chunkZip.file('package.xml', '<Package/>');
    chunkZip.file('profiles/Profile0.profile', '<Profile/>');
    chunkZip.file('classes/ApexClass0.cls', 'public class ApexClass0 {}');
    chunkZip.file('classes/ApexClass0.cls-meta.xml', '<ApexClass/>');
    const zipFile = await chunkZip.generateAsync({ type: 'base64' });

    vi.mocked(retrieveMetadataFromListMetadata).mockResolvedValue({ id: 'retrieve-id' } as never);
    vi.mocked(pollRetrieveMetadataResultsUntilDone).mockResolvedValue({
      zipFile,
      fileProperties: [
        { type: 'Profile', fileName: 'profiles/Profile0.profile' },
        { type: 'ApexClass', fileName: 'classes/ApexClass0.cls' },
      ],
    } as never);
    vi.mocked(getPackageXml).mockResolvedValue('<Package/>');

    const { zip, fileProperties } = await retrieveMetadataChunked(
      {} as SalesforceOrgUi,
      { Profile: makeListItems('Profile', 1) },
      {
        profileCompanions: { ApexClass: makeListItems('ApexClass', 1) },
      },
    );

    expect(fileProperties.map(({ fileName }) => fileName)).toEqual(['profiles/Profile0.profile']);
    expect(
      Object.values(zip.files)
        .filter(({ dir }) => !dir)
        .map(({ name }) => name)
        .sort(),
    ).toEqual(['package.xml', 'profiles/Profile0.profile']);
  });
});

describe('requireCompleteZip', () => {
  const org = { uniqueId: 'org' } as SalesforceOrgUi;
  const selectedMetadata = { ApexClass: makeListItems('ApexClass', 2) };

  /** Every request returns the same path with the given contents */
  async function mockRetrievedFiles(contents: string[]) {
    vi.mocked(retrieveMetadataFromListMetadata)
      .mockReset()
      .mockResolvedValue({ id: 'retrieve-id' } as never);
    vi.mocked(pollRetrieveMetadataResultsUntilDone).mockReset();
    for (const content of contents) {
      const zip = new JSZip();
      zip.file('package.xml', '<Package />');
      zip.file('classes/Shared.cls', content);
      vi.mocked(pollRetrieveMetadataResultsUntilDone).mockResolvedValueOnce({
        zipFile: await zip.generateAsync({ type: 'base64' }),
        fileProperties: [],
      } as never);
    }
  }

  it('fails when the manifest of the whole zip cannot be generated', async () => {
    vi.mocked(getPackageXml).mockReset().mockRejectedValue(new Error('Request failed'));

    await mockRetrievedFiles(['same', 'same']);
    await expect(retrieveMetadataChunked(org, selectedMetadata, { maxComponentsPerChunk: 1, requireCompleteZip: true })).rejects.toThrow(
      'package.xml',
    );

    await mockRetrievedFiles(['same', 'same']);
    await expect(retrieveMetadataChunked(org, selectedMetadata, { maxComponentsPerChunk: 1 })).resolves.toBeTruthy();
  });

  it('fails when two versions of a file cannot be combined', async () => {
    vi.mocked(getPackageXml)
      .mockReset()
      .mockResolvedValue('<Package />' as never);
    await mockRetrievedFiles(['first', 'second']);
    await expect(retrieveMetadataChunked(org, selectedMetadata, { maxComponentsPerChunk: 1, requireCompleteZip: true })).rejects.toThrow(
      'classes/Shared.cls',
    );
  });
});
