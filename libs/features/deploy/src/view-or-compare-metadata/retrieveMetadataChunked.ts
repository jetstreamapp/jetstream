import { JOB_CANCELED_ERROR_MESSAGE, METADATA_TYPES_WITH_FOLDERS } from '@jetstream/shared/constants';
import { getPackageXml, retrieveMetadataFromListMetadata } from '@jetstream/shared/data';
import { pollRetrieveMetadataResultsUntilDone } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { ListMetadataResult, SalesforceOrgUi } from '@jetstream/types';
import JSZip from 'jszip';
import isString from 'lodash/isString';
import { getProfileCompanions, PROFILE_METADATA_TYPE, PROFILE_RETRIEVE_CHUNK_SIZE } from './profileRetrieve';
import { FilePropertiesWithContent } from './viewOrCompareMetadataTypes';
import { chunkListMetadataForRetrieve, mergeMetadataXmlFiles, populateFileContents } from './viewOrCompareMetadataUtils';

export interface ChunkedRetrieveProgress {
  completedChunks: number;
  totalChunks: number;
}

export interface ChunkedRetrieveOptions {
  maxComponentsPerChunk?: number;
  isCanceled?: () => boolean;
  onChecked?: () => void;
  onChunkProgress?: (progress: ChunkedRetrieveProgress) => void;
  /**
   * The components the selected profiles are retrieved alongside, see `getProfileCompanions`. When omitted they
   * are taken from the selection itself. Only the profile files of those requests are returned.
   */
  profileCompanions?: Record<string, ListMetadataResult[]>;
  /** Set to false when only `fileProperties` is needed, the merged zip is then left empty */
  buildZip?: boolean;
  /**
   * Fail instead of returning a zip that would not restore everything in it. Without it the zip falls back to an
   * incomplete manifest, or to one version of a file whose versions could not be combined.
   */
  requireCompleteZip?: boolean;
}

export const PROFILES_WITH_TOO_MANY_COMPONENTS_ERROR_MESSAGE =
  'Profiles are only complete when retrieved together with the objects, classes, pages, tabs and layouts they refer to, and too many of these are selected to retrieve in one request. Select fewer components alongside the profiles.';

export interface RetrieveRequest {
  components: Record<string, ListMetadataResult[]>;
  /** Set when the request names components only so that others come back complete, their files are left out */
  includeFile?: (file: FilePropertiesWithContent) => boolean;
}

/**
 * The retrieve requests for a selection. Salesforce only returns the parts of a profile that relate to other
 * components in the same request, so profiles are requested a few at a time together with every component they
 * can refer to: the given `profileCompanions`, or else the selected ones when the selection has to be split.
 */
export function getRetrieveRequests(
  selectedMetadata: Record<string, ListMetadataResult[]>,
  { maxComponentsPerChunk, profileCompanions }: Pick<ChunkedRetrieveOptions, 'maxComponentsPerChunk' | 'profileCompanions'> = {},
): RetrieveRequest[] {
  const { [PROFILE_METADATA_TYPE]: profiles, ...otherMetadata } = selectedMetadata;
  const chunks = chunkListMetadataForRetrieve(selectedMetadata, maxComponentsPerChunk);
  // A single request of the selection already holds every selected companion
  if (!profiles?.length || (!profileCompanions && chunks.length <= 1)) {
    return chunks.map((components) => ({ components }));
  }
  const companions = profileCompanions ?? getProfileCompanions(otherMetadata);
  if (!companions) {
    throw new Error(PROFILES_WITH_TOO_MANY_COMPONENTS_ERROR_MESSAGE);
  }
  if (Object.keys(companions).length === 0) {
    return chunks.map((components) => ({ components }));
  }
  const profileChunkSize = Math.min(maxComponentsPerChunk ?? PROFILE_RETRIEVE_CHUNK_SIZE, PROFILE_RETRIEVE_CHUNK_SIZE);
  return [
    ...chunkListMetadataForRetrieve(otherMetadata, maxComponentsPerChunk).map((components) => ({ components })),
    ...chunkListMetadataForRetrieve({ [PROFILE_METADATA_TYPE]: profiles }, profileChunkSize).map((profileChunk) => ({
      components: { ...companions, ...profileChunk },
      includeFile: ({ type }: FilePropertiesWithContent) => type === PROFILE_METADATA_TYPE,
    })),
  ];
}

/**
 * Retrieve metadata in chunks sized well below Salesforce's 10,000-file retrieve limit,
 * merging zip files and fileProperties across chunks. Supports cancellation between and during polls.
 */
export async function retrieveMetadataChunked(
  org: SalesforceOrgUi,
  selectedMetadata: Record<string, ListMetadataResult[]>,
  options: ChunkedRetrieveOptions = {},
): Promise<{ zip: JSZip; fileProperties: FilePropertiesWithContent[] }> {
  const {
    maxComponentsPerChunk,
    isCanceled,
    onChecked,
    onChunkProgress,
    profileCompanions,
    buildZip = true,
    requireCompleteZip = false,
  } = options;
  const chunks = getRetrieveRequests(selectedMetadata, { maxComponentsPerChunk, profileCompanions });
  const mergedZip = new JSZip();
  const mergedFileProperties: FilePropertiesWithContent[] = [];
  const mergedFilesByName = new Map<string, FilePropertiesWithContent>();

  if (chunks.length === 0) {
    return { zip: mergedZip, fileProperties: mergedFileProperties };
  }

  for (let i = 0; i < chunks.length; i++) {
    if (isCanceled?.()) {
      throw new Error(JOB_CANCELED_ERROR_MESSAGE);
    }
    onChunkProgress?.({ completedChunks: i, totalChunks: chunks.length });

    const { components, includeFile } = chunks[i];
    const { id } = await retrieveMetadataFromListMetadata(org, components);
    if (isCanceled?.()) {
      throw new Error(JOB_CANCELED_ERROR_MESSAGE);
    }

    const results = await pollRetrieveMetadataResultsUntilDone(org, id, {
      isCanceled,
      onChecked: () => {
        onChecked?.();
      },
    });

    if (isCanceled?.()) {
      throw new Error(JOB_CANCELED_ERROR_MESSAGE);
    }

    if (!isString(results.zipFile)) {
      throw new Error(results.errorMessage || 'No data was returned from Salesforce');
    }

    const chunkZip = await JSZip.loadAsync(results.zipFile, { base64: true });
    const chunkFiles: FilePropertiesWithContent[] = (results.fileProperties || [])
      .map((file) => {
        // Folders don't have a suffix in the fileProperties response, but there is an associated file, so we must add the extension
        if (METADATA_TYPES_WITH_FOLDERS.has(file.type) && file.fileName.includes('/') && !file.fileName.includes('.')) {
          return { ...file, fileName: `${file.fileName}-meta.xml` };
        }
        return { ...file };
      })
      .filter((file) => !includeFile || includeFile(file));

    await populateFileContents(chunkZip, chunkFiles);

    for (const file of chunkFiles) {
      const existingFile = mergedFilesByName.get(file.fileName);
      if (!existingFile) {
        mergedFilesByName.set(file.fileName, file);
        mergedFileProperties.push(file);
      } else if (file.fileName !== 'package.xml' && existingFile.content && file.content) {
        // The same file comes back from several chunks when its children were split between them
        existingFile.content = mergeMetadataXmlFiles(existingFile.content, file.content) ?? existingFile.content;
      }
    }

    // Files that were only requested so that profiles come back complete stay out of the zip as well
    const keptZipPaths = includeFile
      ? new Set(['package.xml', ...chunkFiles.flatMap(({ fileName }) => [fileName, `${fileName}-meta.xml`])])
      : null;
    const zipEntries: Array<{ path: string; entry: JSZip.JSZipObject }> = [];
    if (buildZip) {
      chunkZip.forEach((relativePath, entry) => {
        if (!entry.dir && (!keptZipPaths || keptZipPaths.has(relativePath))) {
          zipEntries.push({ path: relativePath, entry });
        }
      });
    }
    await Promise.all(
      zipEntries.map(async ({ path, entry }) => {
        if (path === 'package.xml' && mergedZip.file('package.xml')) {
          return;
        }
        const existingEntry = mergedZip.file(path);
        if (existingEntry) {
          const mergedXml = mergeMetadataXmlFiles(await existingEntry.async('string'), await entry.async('string'));
          if (mergedXml !== null) {
            mergedZip.file(path, mergedXml);
            return;
          }
          const [existingBytes, incomingBytes] = await Promise.all([existingEntry.async('base64'), entry.async('base64')]);
          if (requireCompleteZip && existingBytes !== incomingBytes) {
            throw new Error(`The parts of ${path} returned by Salesforce could not be combined into one file.`);
          }
        }
        mergedZip.file(path, await entry.async('uint8array'));
      }),
    );

    onChunkProgress?.({ completedChunks: i + 1, totalChunks: chunks.length });
  }

  // When multiple chunks were merged, replace the single-chunk package.xml with a combined manifest
  // so the resulting zip is complete and deployable (e.g. for target org backups).
  if (buildZip && chunks.length > 1 && !isCanceled?.()) {
    try {
      const combinedPackageXml = await getPackageXml(org, selectedMetadata);
      mergedZip.file('package.xml', combinedPackageXml);
    } catch (ex) {
      // Otherwise the package.xml of the first chunk is kept, which only names part of the components
      if (requireCompleteZip) {
        throw new Error(`The package.xml of the zip could not be generated: ${getErrorMessage(ex)}`);
      }
    }
  }

  return { zip: mergedZip, fileProperties: mergedFileProperties };
}
