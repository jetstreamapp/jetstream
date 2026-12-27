import { FileProperties } from '@jetstream/types';

export type OrgType = 'SOURCE' | 'TARGET';
export type EditorType = 'SOURCE' | 'TARGET' | 'DIFF';
export type FilePropertiesWithContent = FileProperties & {
  content?: string;
  /** `content` is then a description of the file (size and hash) rather than the file itself */
  isBinary?: boolean;
};
export type FileListItem = {
  key: string;
  heading: string;
  meta: FileProperties;
};

export interface FileItemMetadata {
  type: string; // TODO:
  filename: string;
  source: FilePropertiesWithContent;
  target?: FilePropertiesWithContent;
  targetHasLoaded: boolean;
  sourceAndTargetMatch: boolean;
}

export interface DeployFromCompareMetadataItem {
  type: string;
  items: FileItemMetadata[];
}
