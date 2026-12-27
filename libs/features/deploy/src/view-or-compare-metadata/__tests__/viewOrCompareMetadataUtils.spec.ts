import { FileProperties } from '@jetstream/types';
import { TreeItems } from '@jetstream/ui';
import JSZip from 'jszip';
import { FileItemMetadata, FilePropertiesWithContent } from '../viewOrCompareMetadataTypes';
import {
  buildTree,
  countMetadataFiles,
  filterUnchangedFiles,
  getDeployMetadataFromComparisonTree,
  populateFileContents,
} from '../viewOrCompareMetadataUtils';

function getFileProperties(fileName: string): FileProperties {
  return {
    type: 'ApexClass',
    createdById: '005000000000000',
    createdByName: 'Test User',
    createdDate: '2026-01-01T00:00:00.000Z',
    fileName,
    fullName: fileName.split('/').pop() as string,
    id: '01p000000000000',
    lastModifiedById: '005000000000000',
    lastModifiedByName: 'Test User',
    lastModifiedDate: '2026-01-01T00:00:00.000Z',
  };
}

function getFileNode(
  fileName: string,
  sourceAndTargetMatch: boolean,
  existsInTarget = sourceAndTargetMatch,
  { hasContent = true }: { hasContent?: boolean } = {},
): TreeItems<FileItemMetadata | null> {
  const name = fileName.split('/').pop() as string;
  const content = hasContent ? 'source' : undefined;
  return {
    id: fileName,
    label: name,
    title: name,
    meta: {
      type: 'ApexClass',
      filename: fileName,
      source: { ...getFileProperties(fileName), content },
      target: existsInTarget ? { ...getFileProperties(fileName), content } : undefined,
      targetHasLoaded: true,
      sourceAndTargetMatch,
    },
    treeItems: [],
  };
}

function getFolderNode(name: string, treeItems: TreeItems<FileItemMetadata | null>[]): TreeItems<FileItemMetadata | null> {
  return { id: `FOLDER|${name}|0|${name}`, label: name, title: name, meta: null, treeItems };
}

describe('filterUnchangedFiles', () => {
  it('removes files that match the target org and keeps the ones that do not', () => {
    const files = [
      getFolderNode('classes', [
        getFileNode('classes/Matching.cls', true),
        getFileNode('classes/Different.cls', false),
        getFileNode('classes/AlsoMatching.cls', true),
      ]),
    ];

    const results = filterUnchangedFiles(files);

    expect(results).toHaveLength(1);
    expect(results[0].treeItems?.map(({ id }) => id)).toEqual(['classes/Different.cls']);
  });

  it('prunes folders that no longer have any files', () => {
    const files = [
      getFolderNode('classes', [getFileNode('classes/Different.cls', false)]),
      getFolderNode('triggers', [getFileNode('triggers/Matching.trigger', true)]),
    ];

    const results = filterUnchangedFiles(files);

    expect(results.map(({ id }) => id)).toEqual(['FOLDER|classes|0|classes']);
  });

  it('keeps nested folders that still have a changed descendant', () => {
    const files = [
      getFolderNode('reports', [
        getFolderNode('MyFolder', [
          getFileNode('reports/MyFolder/Changed.report', false),
          getFileNode('reports/MyFolder/Same.report', true),
        ]),
        getFolderNode('OtherFolder', [getFileNode('reports/OtherFolder/Same.report', true)]),
      ]),
    ];

    const results = filterUnchangedFiles(files);

    expect(results).toHaveLength(1);
    expect(results[0].treeItems?.map(({ id }) => id)).toEqual(['FOLDER|MyFolder|0|MyFolder']);
    expect(results[0].treeItems?.[0].treeItems?.map(({ id }) => id)).toEqual(['reports/MyFolder/Changed.report']);
  });

  it('preserves the id, label and metadata of retained nodes', () => {
    const changedFile = getFileNode('classes/Different.cls', false);
    const folder = getFolderNode('classes', [changedFile, getFileNode('classes/Matching.cls', true)]);

    const [resultFolder] = filterUnchangedFiles([folder]);

    expect(resultFolder.id).toBe(folder.id);
    expect(resultFolder.label).toBe(folder.label);
    expect(resultFolder.treeItems?.[0]).toBe(changedFile);
  });

  it('handles files that are not inside a folder', () => {
    const files = [getFileNode('Different.cls', false), getFileNode('Matching.cls', true)];

    expect(filterUnchangedFiles(files).map(({ id }) => id)).toEqual(['Different.cls']);
  });

  it('keeps files that are missing from the target org even if they compare as matching', () => {
    // Content is undefined when a file could not be read out of the zip, which compares equal to an absent target file
    const files = [getFolderNode('classes', [getFileNode('classes/Missing.cls', true, false), getFileNode('classes/Matching.cls', true)])];

    const results = filterUnchangedFiles(files);

    expect(results[0].treeItems?.map(({ id }) => id)).toEqual(['classes/Missing.cls']);
  });

  it('keeps files where neither side has content even though they compare as matching', () => {
    // Content is undefined when a file could not be read out of the zip - undefined compares equal to undefined,
    // so the file may actually be different and must not be hidden
    const files = [
      getFolderNode('classes', [
        getFileNode('classes/Unreadable.cls', true, true, { hasContent: false }),
        getFileNode('classes/Matching.cls', true),
      ]),
    ];

    const results = filterUnchangedFiles(files);

    expect(results[0].treeItems?.map(({ id }) => id)).toEqual(['classes/Unreadable.cls']);
  });

  it('returns an empty array when every file matches', () => {
    const files = [getFolderNode('classes', [getFileNode('classes/Matching.cls', true)])];

    expect(filterUnchangedFiles(files)).toEqual([]);
  });
});

describe('countMetadataFiles', () => {
  it('counts files and ignores folders at any depth', () => {
    const files = [
      getFolderNode('classes', [getFileNode('classes/One.cls', true), getFileNode('classes/Two.cls', false)]),
      getFolderNode('reports', [getFolderNode('MyFolder', [getFileNode('reports/MyFolder/One.report', false)])]),
      getFileNode('Root.cls', false),
    ];

    expect(countMetadataFiles(files)).toBe(4);
  });

  it('returns zero for an empty tree', () => {
    expect(countMetadataFiles([])).toBe(0);
  });
});

describe('getDeployMetadataFromComparisonTree', () => {
  function getFile(type: string, fileName: string, fullName: string, content = 'same') {
    return { ...getFileProperties(fileName), type, fullName, content };
  }

  function getComponents(source: ReturnType<typeof getFile>[], target: ReturnType<typeof getFile>[]) {
    return getDeployMetadataFromComparisonTree(buildTree(source, target)).map(({ type, items }) => ({
      type,
      items: items.map((item) => [item.source.fullName, item.sourceAndTargetMatch]),
    }));
  }

  it('includes a bundle once and marks it different when any of its files are different', () => {
    const target = [
      getFile('LightningComponentBundle', 'lwc/changed/changed.html', 'changed'),
      getFile('LightningComponentBundle', 'lwc/changed/changed.js', 'changed'),
      getFile('LightningComponentBundle', 'lwc/same/same.js', 'same'),
    ];
    const source = target.map((file) => (file.fileName.endsWith('changed.js') ? { ...file, content: 'different' } : file));

    expect(getComponents(source, target)).toEqual([
      {
        type: 'LightningComponentBundle',
        items: [
          ['changed', false],
          ['same', true],
        ],
      },
    ]);
  });

  it('includes metadata in folders alongside the folders themselves', () => {
    const source = [
      getFile('Report', 'reports/MyFolder-meta.xml', 'MyFolder'),
      getFile('Report', 'reports/MyFolder/MyReport.report', 'MyFolder/MyReport'),
      getFile('ApexClass', 'classes/MyClass.cls', 'MyClass'),
    ];

    const components = getComponents(source, []);

    expect(components.map(({ type }) => type)).toEqual(['ApexClass', 'Report']);
    expect(components[1].items.map(([fullName]) => fullName).sort()).toEqual(['MyFolder', 'MyFolder/MyReport']);
  });
});

describe('populateFileContents', () => {
  const getContent = async (bytes: number[] | string, type = 'StaticResource') => {
    const zip = new JSZip();
    zip.file('staticresources/File.resource', typeof bytes === 'string' ? bytes : new Uint8Array(bytes));
    const file: FilePropertiesWithContent = { ...getFileProperties('staticresources/File.resource'), type };
    await populateFileContents(zip, [file]);
    return file;
  };

  it('describes binary files, so that different ones are not read as the same text', async () => {
    // Neither is valid text, decoded they would both become the same replacement characters
    const first = await getContent([0xff, 0xfe, 0x01]);
    const second = await getContent([0xfe, 0xff, 0x01]);
    expect(first.isBinary).toBe(true);
    expect(first.content).toContain('Size: 3 bytes');
    expect(first.content).not.toBe(second.content);
    expect((await getContent([0xff, 0xfe, 0x01])).content).toBe(first.content);
  });

  it('keeps the content of text files', async () => {
    const file = await getContent('const name = "Zoë";');
    expect(file.isBinary).toBeUndefined();
    expect(file.content).toBe('const name = "Zoë";');
  });
});
