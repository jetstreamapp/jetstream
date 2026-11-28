import { ListMetadataResult } from '@jetstream/types';
import { describe, expect, it } from 'vitest';
import { MAX_PROFILE_COMPANIONS_WITH_FILES, PROFILE_RETRIEVE_CHUNK_SIZE } from '../../org-alignment/orgAlignmentMetadataClassification';
import { getRetrieveRequests, PROFILES_WITH_TOO_MANY_COMPONENTS_ERROR_MESSAGE } from '../retrieveMetadataChunked';
import { FilePropertiesWithContent } from '../viewOrCompareMetadataTypes';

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

  it('adds the given components to every request', () => {
    const includeWithEveryChunk = { ApexClass: makeListItems('ApexClass', 2) };

    const requests = getRetrieveRequests({ Profile: makeListItems('Profile', 3) }, { maxComponentsPerChunk: 2, includeWithEveryChunk });

    expect(requests.map(({ components }) => [components.ApexClass.length, components.Profile.length])).toEqual([
      [2, 2],
      [2, 1],
    ]);
  });
});
