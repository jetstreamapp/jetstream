import { InputReadFileContent, SalesforceOrgUi } from '@jetstream/types';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import JSZip from 'jszip';
import { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeployMetadataPackageConfigModal from '../DeployMetadataPackageConfigModal';

const mocks = vi.hoisted(() => ({ readFile: null as null | ((file: InputReadFileContent) => Promise<void>) }));

vi.mock('@jetstream/shared/ui-utils', () => ({ getOrgType: () => 'Sandbox', tracker: { error: vi.fn() }, useNonInitialEffect: vi.fn() }));
vi.mock('@jetstream/ui', () => ({
  FileSelector: ({ filename, onReadFile }: { filename: string; onReadFile: (file: InputReadFileContent) => Promise<void> }) => {
    mocks.readFile = onReadFile;
    return <div>File: {filename}</div>;
  },
  Grid: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  GridCol: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Modal: ({ children, footer }: { children: ReactNode; footer: ReactNode }) => (
    <div>
      {children}
      {footer}
    </div>
  ),
}));
vi.mock('@jetstream/ui-core', () => ({ GroupScopedOrgsCombobox: () => null, OrgLabelBadge: () => null }));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return { salesforceOrgsState: atom([]) };
});
vi.mock('../../utils/DeployMetadataOptions', () => ({ default: () => null }));

const org = { uniqueId: 'org' } as SalesforceOrgUi;

function getZip(fileName: string) {
  return { files: { [fileName]: {} }, filter: () => [] } as unknown as JSZip;
}

function readFile(filename: string) {
  const content = new ArrayBuffer(1);
  const done = mocks.readFile?.({ filename, extension: '.zip', content } as InputReadFileContent);
  return { content, done };
}

describe('DeployMetadataPackageConfigModal', () => {
  const pendingZips: { resolve: (zip: JSZip) => void; reject: (error: Error) => void }[] = [];
  const onDeploy = vi.fn();

  const deployButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Deploy' });

  beforeEach(() => {
    pendingZips.length = 0;
    onDeploy.mockReset();
    vi.spyOn(JSZip, 'loadAsync').mockImplementation(() => new Promise((resolve, reject) => pendingZips.push({ resolve, reject })));
    render(<DeployMetadataPackageConfigModal selectedOrg={org} onClose={vi.fn()} onDeploy={onDeploy} />);
  });

  async function loadPackage(filename: string) {
    await act(async () => {
      const { done } = readFile(filename);
      pendingZips.at(-1)?.resolve(getZip(`${filename}-content`));
      await done;
    });
  }

  it('cannot deploy the previous package while a replacement is being read', async () => {
    await loadPackage('first.zip');
    expect(deployButton().disabled).toBe(false);

    act(() => void readFile('second.zip'));

    expect(screen.getByText('File: second.zip')).toBeTruthy();
    expect(deployButton().disabled).toBe(true);
  });

  it('uses the last selected file when an earlier one finishes afterwards', async () => {
    let second: ReturnType<typeof readFile> | undefined;
    await act(async () => {
      const first = readFile('first.zip');
      second = readFile('second.zip');
      pendingZips[1].resolve(getZip('second-content'));
      pendingZips[0].resolve(getZip('first-content'));
      await Promise.all([first.done, second.done]);
    });

    await userEvent.click(deployButton());

    const [fileInfo] = onDeploy.mock.calls[0];
    expect(fileInfo).toMatchObject({ filename: 'second.zip', fileContents: ['second-content'] });
    expect(fileInfo.file).toBe(second?.content);
  });

  it('cannot deploy the previous package after an invalid file was selected', async () => {
    await loadPackage('first.zip');

    await act(async () => {
      const { done } = readFile('invalid.zip');
      pendingZips.at(-1)?.reject(new Error('not a zip'));
      await done;
    });

    expect(screen.getByText(/There was an error reading the zip file/)).toBeTruthy();
    expect(deployButton().disabled).toBe(true);
  });
});
