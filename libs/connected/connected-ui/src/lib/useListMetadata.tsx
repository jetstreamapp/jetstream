import { logger } from '@jetstream/shared/client-logger';
import { METADATA_TYPES_WITH_NESTED_FOLDERS } from '@jetstream/shared/constants';
import { listMetadata as listMetadataApi, queryAll, queryWithCache } from '@jetstream/shared/data';
import { tracker, useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { getErrorMessage, groupByFlat, orderObjectsBy, splitArrayToMaxSize } from '@jetstream/shared/utils';
import { ListMetadataQuery, ListMetadataResult, SalesforceOrgUi } from '@jetstream/types';
import { composeQuery, getField } from '@jetstreamapp/soql-parser-js';
import { formatRelative } from 'date-fns/formatRelative';
import { parseISO } from 'date-fns/parseISO';
import PQueue from 'p-queue';
import { useCallback, useEffect, useRef, useState } from 'react';

// https://developer.salesforce.com/docs/atlas.en-us.api_meta.meta/api_meta/meta_listmetadata.htm

// The queries array can contain up to three ListMetadataQuery queries for each call
const MAX_FOLDER_REQUESTS = 3;

export interface ListMetadataQueryExtended extends ListMetadataQuery {
  inFolder?: boolean;
}

export interface ListMetadataResultItem {
  type: string;
  folder?: string | null;
  inFolder: boolean;
  loading: boolean;
  error: boolean | null;
  lastRefreshed: string | null;
  items: ListMetadataResult[];
}

interface FolderRecord {
  Id: string;
  DeveloperName: string;
  ParentId: string | null;
  Type:
    | 'Document'
    | 'Email'
    | 'Report'
    | 'Dashboard'
    | 'QuickText'
    | 'Macro'
    | 'EmailTemplate'
    | 'ActionCadence'
    | 'AnalyticAssetCollection';
}

export interface CustomMetadataTypeRecord {
  Id: string;
  QualifiedApiName: string;
  SystemModstamp: string;
}

const getFolderSoqlQuery = (type: string) => {
  return `SELECT Id, DeveloperName, ParentId, Type FROM Folder WHERE type = '${type}' ORDER BY Type, ParentId NULLS FIRST`;
};

const getPersonTypeSoqlQuery = () => {
  return `SELECT DeveloperName, SobjectType FROM RecordType WHERE IsPersonType = TRUE`;
};

/**
 * Some items are in the list twice (Salesforce bug - specifically Account shows up twice).
 * Include id in the dedup key so Classic and Lightning EmailTemplates that share a fullName but
 * have different ids are both kept.
 *
 */
function dedupeListMetadataItems(items: ListMetadataResult[]): ListMetadataResult[] {
  const seenKeys = new Set<string>();
  return items.filter((item) => {
    const key = `${item.type}:${item.fullName}:${item.id}`;
    if (seenKeys.has(key)) {
      return false;
    }
    seenKeys.add(key);
    return true;
  });
}

// helper method
async function fetchListMetadata(
  selectedOrg: SalesforceOrgUi,
  item: ListMetadataResultItem,
  skipRequestCache = false,
  skipCacheIfOlderThan?: number,
): Promise<ListMetadataResultItem> {
  const { type, folder } = item;
  // eslint-disable-next-line prefer-const
  let { data: items, cache } = await listMetadataApi(
    selectedOrg,
    [{ type, folder: folder || undefined }],
    skipRequestCache,
    skipCacheIfOlderThan,
  );

  /**
   * Special handling for PersonAccount record types to work around Salesforce nuance
   * The fullName is incorrect for PersonAccount record types, they show up under the `Account.` prefix
   */
  if (item.type === 'RecordType') {
    try {
      // Fetch all person account record types
      const personAccountRecordTypes = await queryWithCache<{ DeveloperName: string; SobjectType: string }>(
        selectedOrg,
        getPersonTypeSoqlQuery(),
      ).then((results) => results.data.queryResults.records);

      if (personAccountRecordTypes.length > 0) {
        const personAccountsWithFullName = personAccountRecordTypes.map((record) => ({
          ...record,
          fullName: `${record.SobjectType}.${record.DeveloperName}`,
        }));
        const recordTypesByFullName = groupByFlat(personAccountsWithFullName, 'fullName');
        // Replace fullName prefix "Account" with "PersonAccount"
        items = items.map((listMetadataItem) => {
          const personAccountRecordType = recordTypesByFullName[listMetadataItem.fullName];
          if (listMetadataItem.type !== 'RecordType' || !personAccountRecordType) {
            return listMetadataItem;
          }
          return { ...listMetadataItem, fullName: `PersonAccount.${personAccountRecordType.DeveloperName}` };
        });
      }
    } catch (ex) {
      // IsPersonType only exists in orgs with Person Accounts enabled (INVALID_FIELD otherwise).
      // This is expected, there is nothing to monkey-patch, so don't log it as an error.
      logger.warn('Skipping PersonAccount record type patch', getErrorMessage(ex));
    }
  }

  /**
   * Special handling for CustomMetadata to add in the correct audit field information
   *
   * Note: For managed components, the namespacePrefix exists for installed packages but is not included
   * in the org that has declared the namespace since we call the API with callOptions.defaultNamespace
   *
   */
  if (item.type === 'CustomMetadata') {
    try {
      const queries = Array.from(
        new Set(
          items.map(
            ({ fullName, namespacePrefix }) =>
              `${namespacePrefix && !fullName.startsWith(namespacePrefix) ? `${namespacePrefix}__` : ''}${fullName.split('.')[0]}__mdt`,
          ),
        ),
      ).map((objectName) => ({
        objectName,
        query: composeQuery({
          fields: [getField('Id'), getField('QualifiedApiName'), getField('SystemModstamp')],
          sObject: objectName,
        }),
      }));
      const customMetadataRecordsByFullName: Record<string, Record<string, CustomMetadataTypeRecord>> = {};

      const queue = new PQueue({ concurrency: 4 });

      await Promise.all(
        queries.map(({ query, objectName }) =>
          queue.add(async () => {
            try {
              customMetadataRecordsByFullName[objectName.replace('__mdt', '')] = groupByFlat(
                await queryAll<CustomMetadataTypeRecord>(selectedOrg, query).then((response) => response.queryResults.records),
                'QualifiedApiName',
              );
            } catch (ex) {
              logger.error(`Error fetching Custom Metadata Records for ${objectName}`, ex);
            }
          }),
        ),
      );

      items.forEach((metadataItem) => {
        let [objectName, recordName] = metadataItem.fullName.split('.');
        if (metadataItem.namespacePrefix && !metadataItem.fullName.startsWith(metadataItem.namespacePrefix)) {
          objectName = `${metadataItem.namespacePrefix}__${objectName}`;
          recordName = `${metadataItem.namespacePrefix}__${recordName}`;
        }
        const record = customMetadataRecordsByFullName[objectName]?.[recordName];
        if (record) {
          metadataItem.lastModifiedDate = parseISO(record.SystemModstamp);
        }
      });
    } catch (ex) {
      logger.error('Error enriching SystemModstamp on Custom Metadata Record', ex);
    }
  }

  return {
    ...item,
    items: orderObjectsBy(items, 'fullName'),
    loading: false,
    lastRefreshed: cache ? `Last updated ${formatRelative(cache.age, new Date())}` : null,
  };
}

/**
 * Recursively fetch all metadata inside all unmanaged folders
 *
 * Used when inFolder=true (Dashboard, Document, Email/EmailTemplate, Report)
 *
 * https://developer.salesforce.com/docs/atlas.en-us.api_meta.meta/api_meta/meta_folder.htm
 *
 * @param selectedOrg
 * @param item
 * @param filterFn
 * @param skipRequestCache
 */
async function fetchListMetadataForItemsInFolder(
  selectedOrg: SalesforceOrgUi,
  item: ListMetadataResultItem,
  skipRequestCache = false,
  skipCacheIfOlderThan?: number,
): Promise<ListMetadataResultItem> {
  const { type } = item;
  const typeWithFolder = type === 'EmailTemplate' ? ['EmailFolder', 'EmailTemplateFolder'] : [`${type}Folder`];
  let outputItems: ListMetadataResult[] = [];
  // get list of folders
  const { data, cache } = await listMetadataApi(
    selectedOrg,
    typeWithFolder.map((folderType): ListMetadataQuery => ({ type: folderType })),
    skipRequestCache,
    skipCacheIfOlderThan,
  );

  /**
   * Some metadata types can have nested folders, but metadata returned does not include the full path of the folder
   * This generally works to download, but the fullName in package.xml would be incorrect and trying to re-upload the data would fail
   *
   * To get around this, we query all folders and figure out the full path for each folder and replace the fullName with the full path
   *
   * @example {'SubSubFolder2': 'RootFolder/SubFolder1/SubSubFolder2'}
   */
  let foldersByPath: Record<string, string> = {};
  if (METADATA_TYPES_WITH_NESTED_FOLDERS.has(type)) {
    foldersByPath = await getFullFolderPathByFolderDeveloperName(selectedOrg, type);
  }

  // we need to fetch for each folder, split into sets of 3
  // dedupe folder names — EmailTemplate queries both EmailFolder and EmailTemplateFolder which can share folder names like `unfiled$public`
  const folderFullNames = Array.from(
    new Set(data.filter((folder) => folder.manageableState === 'unmanaged').map(({ fullName }) => fullName)),
  );
  const folderItems = splitArrayToMaxSize(folderFullNames, MAX_FOLDER_REQUESTS);

  for (const currFolderItem of folderItems) {
    if (currFolderItem.length) {
      const { data: items } = await listMetadataApi(
        selectedOrg,
        currFolderItem.map((folder) => ({ type, folder })),
        skipRequestCache,
      );

      // replace fullName with full path for reports
      // this ensues exports properly include the correct filePath
      if (METADATA_TYPES_WITH_NESTED_FOLDERS.has(type)) {
        items.forEach((item) => {
          const [folder, name] = item.fullName.split('/');
          if (folder && name && foldersByPath[folder]) {
            item.fullName = `${foldersByPath[folder]}/${name}`;
          }
        });
      }

      outputItems = outputItems.concat(items);
    }
  }

  return {
    ...item,
    items: orderObjectsBy(outputItems, 'fullName'),
    loading: false,
    lastRefreshed: cache ? `Last updated ${formatRelative(cache.age, new Date())}` : null,
  };
}

/**
 * Folders need to include their full folder path and must end with "/" so the API knows they are a folder
 * and not a metadata item.
 *
 * Reference: https://github.com/forcedotcom/source-deploy-retrieve/commit/4d35ce333d59ec18ac9fe3ca730dbd2dd34f06ff
 *
 */
export async function mutateFullNameForFolderToIncludeFullPath(selectedOrg: SalesforceOrgUi, responseItem: ListMetadataResultItem) {
  if (!responseItem || !responseItem.items || !responseItem.type.endsWith('Folder')) {
    return;
  }
  const folderType = responseItem.type.replace(/Folder$/, '');
  const foldersByPath = await getFullFolderPathByFolderDeveloperName(selectedOrg, folderType);

  responseItem.items.forEach((item) => {
    if (foldersByPath[item.fullName] && foldersByPath[item.fullName] !== item.fullName) {
      item.fullName = foldersByPath[item.fullName];
    }
    if (!item.fullName.endsWith('/')) {
      item.fullName += '/';
    }
  });
}

export async function getFullFolderPathByFolderDeveloperName(
  selectedOrg: SalesforceOrgUi,
  // Types are listed here mostly for documentation purposes
  type:
    | 'Document'
    | 'Email'
    | 'Report'
    | 'Dashboard'
    | 'QuickText'
    | 'Macro'
    | 'EmailTemplate'
    | 'ActionCadence'
    | 'Capstone'
    | 'AnalyticAssetCollection'
    | string,
) {
  const reportFolders = await queryAll<FolderRecord>(selectedOrg, getFolderSoqlQuery(type));
  const foldersById = groupByFlat(reportFolders.queryResults.records, 'Id');

  return reportFolders.queryResults.records.reduce((foldersByPath: Record<string, string>, folder) => {
    const fullPath = getFullFolderPath(folder, foldersById);
    if (fullPath) {
      foldersByPath[folder.DeveloperName] = fullPath;
    } else {
      logger.warn('[ERROR] Could not find parent folder for folder', folder);
    }
    return foldersByPath;
  }, {});
}

/**
 * Walks up to the root folder, since the query cannot return every parent before its children.
 * Returns null if any ancestor is missing, a partial path would be written to package.xml as if it were valid.
 */
function getFullFolderPath(folder: FolderRecord, foldersById: Record<string, FolderRecord>): string | null {
  const path = [folder.DeveloperName];
  const visitedIds = new Set([folder.Id]);
  let { ParentId } = folder;
  while (ParentId) {
    const parentFolder: FolderRecord | undefined = foldersById[ParentId];
    if (!parentFolder || visitedIds.has(parentFolder.Id)) {
      return null;
    }
    visitedIds.add(parentFolder.Id);
    path.unshift(parentFolder.DeveloperName);
    ({ ParentId } = parentFolder);
  }
  return path.join('/');
}

/**
 * Fetch and normalize all ListMetadataResult entries for a single metadata type on an org.
 * Handles folder-based types, nested folder paths, PersonAccount RecordTypes, CustomMetadata
 * SystemModstamp enrichment, and Salesforce duplicate deduplication.
 */
export async function fetchListMetadataForType(
  selectedOrg: SalesforceOrgUi,
  query: ListMetadataQueryExtended,
  options: {
    skipRequestCache?: boolean;
    skipCacheIfOlderThan?: number;
  } = {},
): Promise<ListMetadataResultItem> {
  const { skipRequestCache = false, skipCacheIfOlderThan } = options;
  const item: ListMetadataResultItem = {
    type: query.type,
    folder: query.folder,
    inFolder: query.inFolder ?? false,
    loading: true,
    error: null,
    lastRefreshed: null,
    items: [],
  };

  let responseItem: ListMetadataResultItem;
  if (item.inFolder) {
    responseItem = await fetchListMetadataForItemsInFolder(selectedOrg, item, skipRequestCache, skipCacheIfOlderThan);
  } else {
    responseItem = await fetchListMetadata(selectedOrg, item, skipRequestCache, skipCacheIfOlderThan);
  }

  if (item.type.endsWith('Folder')) {
    await mutateFullNameForFolderToIncludeFullPath(selectedOrg, responseItem);
  }

  if (responseItem?.items) {
    responseItem.items = dedupeListMetadataItems(responseItem.items);
  }

  return responseItem;
}

/**
 * Hook to call ListMetadata
 * This will make 1 api call per type (or more if folders)
 *
 * This will NOT automatically make api calls
 * loadListMetadata() must be invoked manually
 *
 * @param selectedOrg
 * @param types
 */
export function useListMetadata(selectedOrg: SalesforceOrgUi) {
  const isMounted = useRef(true);
  // Incremented for every load and on org change so responses for a previous org/request are ignored
  const latestRequestId = useRef(0);
  // Single item loads run alongside each other and the full load, so they are only superseded by an org change
  const currentOrgId = useRef(selectedOrg?.uniqueId);
  const [listMetadataItems, setListMetadataItems] = useState<Record<string, ListMetadataResultItem>>();
  const [loading, setLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [initialLoadFinished, setInitialLoadFinished] = useState(false);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  // Must be declared before (and so run before) any effect in the consumer that loads metadata for the new org
  useNonInitialEffect(() => {
    latestRequestId.current++;
    currentOrgId.current = selectedOrg?.uniqueId;
    setListMetadataItems(undefined);
    setInitialLoadFinished(false);
    setLoading(false);
    setHasError(false);
  }, [selectedOrg?.uniqueId]);

  /**
   * Load metadata metadata for items
   *
   * @param options.metadataToRetain - If provided, these items will not be re-fetched
   * @param options.skipRequestCache - If true, then the items will be re-fetched without using the cache
   * @param options.skipCacheIfOlderThan - If provided (ms), then skip the cache if the cache is older than this date
   *
   */
  const loadListMetadata = useCallback(
    async (
      types: ListMetadataQueryExtended[],
      options: {
        metadataToRetain?: Record<string, ListMetadataResultItem>;
        skipRequestCache?: boolean;
        skipCacheIfOlderThan?: number;
      } = {},
    ) => {
      if (!selectedOrg?.uniqueId || !types?.length) {
        return;
      }

      const requestId = ++latestRequestId.current;
      const isSuperseded = () => !isMounted.current || requestId !== latestRequestId.current;

      options = options || {};
      const metadataToRetain = options.metadataToRetain;
      const skipRequestCache = options.skipRequestCache ?? false;
      const skipCacheIfOlderThan = options.skipCacheIfOlderThan;

      try {
        setLoading(true);
        setHasError(false);

        let itemsToProcess = types.map(({ type, folder, inFolder }): ListMetadataResultItem => ({
          type,
          folder,
          inFolder: inFolder ?? false,
          loading: true,
          error: null,
          lastRefreshed: null,
          items: [],
        }));

        const newMetadataItems = groupByFlat(itemsToProcess, 'type');

        /**
         * If keep if existing flag is set
         * then do not re-fetch metadata for existing types
         * types[] still determines which items are retained, so existing items may be omitted
         * (e.x. user unchecked)
         */
        if (metadataToRetain) {
          const existingMetadataTypes = new Set();
          Object.keys(metadataToRetain).forEach((existingItemKey) => {
            // An item that is still loading belongs to a load that this one supersedes, so it has to be fetched again
            if (newMetadataItems[existingItemKey] && !metadataToRetain[existingItemKey].loading) {
              existingMetadataTypes.add(existingItemKey);
              // replace new item with existing item
              newMetadataItems[existingItemKey] = metadataToRetain[existingItemKey];
            }
          });
          // if exists, do not re-fetch
          itemsToProcess = itemsToProcess.filter(({ type }) => !existingMetadataTypes.has(type));
        }

        setListMetadataItems(newMetadataItems);

        for (const item of itemsToProcess) {
          const { type, inFolder } = item;
          try {
            let responseItem: ListMetadataResultItem;
            if (inFolder) {
              // handle additional fetches required if type is in folder
              responseItem = await fetchListMetadataForItemsInFolder(selectedOrg, item, skipRequestCache, skipCacheIfOlderThan);
            } else {
              responseItem = await fetchListMetadata(selectedOrg, item, skipRequestCache, skipCacheIfOlderThan);
            }

            // Ensure nested folders have the full path in their name
            if (item.type.endsWith('Folder')) {
              await mutateFullNameForFolderToIncludeFullPath(selectedOrg, responseItem);
            }

            if (responseItem?.items) {
              responseItem.items = dedupeListMetadataItems(responseItem.items);
            }

            if (isSuperseded()) {
              break;
            }
            setListMetadataItems((previousItems) => ({ ...previousItems, [type]: responseItem }));
          } catch (ex) {
            logger.error(ex);
            if (isSuperseded()) {
              break;
            }
            setListMetadataItems((previousItems) =>
              previousItems && previousItems[type]
                ? {
                    ...previousItems,
                    [type]: { ...previousItems[type], loading: false, error: true, items: [], lastRefreshed: null },
                  }
                : previousItems,
            );
          }
        }

        if (isSuperseded()) {
          return;
        }
        setInitialLoadFinished(true);
      } catch (ex) {
        logger.error(ex);
        tracker.error('List Metadata Failed', ex);
        if (isSuperseded()) {
          return;
        }
        setHasError(true);
      }
      setLoading(false);
    },
    [selectedOrg],
  );

  /**
   * Load / Reload metadata just for one item
   * Used to allow user to refresh just one item
   * or retry if there was an error
   */
  const loadListMetadataItem = useCallback(
    async (item: ListMetadataResultItem) => {
      const { type, inFolder } = item;
      const isSuperseded = () => !isMounted.current || selectedOrg?.uniqueId !== currentOrgId.current;
      try {
        setListMetadataItems((previousItems) =>
          previousItems && previousItems[type]
            ? {
                ...previousItems,
                [type]: { ...previousItems[type], loading: true, error: false, items: [], lastRefreshed: null },
              }
            : previousItems,
        );

        let responseItem: ListMetadataResultItem;
        if (inFolder) {
          // handle additional fetches required if type is in folder
          responseItem = await fetchListMetadataForItemsInFolder(selectedOrg, item, true);
        } else {
          responseItem = await fetchListMetadata(selectedOrg, item, true);
        }

        // Ensure nested folders have the full path in their name
        if (item.type.endsWith('Folder')) {
          await mutateFullNameForFolderToIncludeFullPath(selectedOrg, responseItem);
        }

        if (responseItem?.items) {
          responseItem.items = dedupeListMetadataItems(responseItem.items);
        }

        if (isSuperseded()) {
          return;
        }
        setListMetadataItems((previousItems) => ({ ...previousItems, [type]: responseItem }));
      } catch {
        if (isSuperseded()) {
          return;
        }
        setListMetadataItems((previousItems) =>
          previousItems && previousItems[type]
            ? {
                ...previousItems,
                [type]: { ...previousItems[type], loading: false, error: true, items: [], lastRefreshed: null },
              }
            : previousItems,
        );
      }
    },
    [selectedOrg],
  );

  return {
    loadListMetadata,
    loadListMetadataItem,
    loading,
    listMetadataItems,
    initialLoadFinished,
    hasError,
  };
}
