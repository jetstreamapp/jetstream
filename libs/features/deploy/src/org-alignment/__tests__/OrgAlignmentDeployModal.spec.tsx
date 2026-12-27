import { ListMetadataResult, SalesforceOrgUi } from '@jetstream/types';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeployMetadataToOrgStatusModalProps } from '../../deploy-to-different-org/DeployMetadataToOrgStatusModal';
import OrgAlignmentDeployModal from '../OrgAlignmentDeployModal';
import { OrgAlignmentComponentItem } from '../orgAlignmentTypes';

// The `@jetstream/ui` barrel pulls in a drag-and-drop dependency that reads `ResizeObserver` at module evaluation
vi.hoisted(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

const mocks = vi.hoisted(() => ({
  fetchListMetadataForType: vi.fn(),
  retrieveMetadataChunked: vi.fn(),
  saveFile: vi.fn(),
  statusModalProps: vi.fn(),
}));

vi.mock('@jetstream/connected-ui', () => ({
  fetchListMetadataForType: mocks.fetchListMetadataForType,
  getMetadataLabelFromFullName: (type: string) => type,
}));

vi.mock('@jetstream/shared/ui-utils', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  saveFile: mocks.saveFile,
}));

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  queryAllUsingOffset: vi.fn().mockResolvedValue({ queryResults: { records: [] } }),
}));

vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return {
    applicationCookieState: atom({ serverUrl: 'https://example.com' }),
    googleDriveAccessState: atom({ hasGoogleDriveAccess: false, googleShowUpgradeToPro: false }),
    useOperationAccess: () => ({ allowed: true }),
  };
});

vi.mock('@jetstream/ui-core', () => ({
  fromJetstreamEvents: { emit: vi.fn() },
  OrgLabelBadge: ({ org }: { org: { label: string } }) => <span>{org.label}</span>,
}));

vi.mock('../../view-or-compare-metadata/retrieveMetadataChunked', () => ({
  retrieveMetadataChunked: mocks.retrieveMetadataChunked,
}));

vi.mock('../../deploy-to-different-org/DeployMetadataToOrgStatusModal', () => ({
  default: (props: DeployMetadataToOrgStatusModalProps) => {
    mocks.statusModalProps(props);
    return (
      <div>
        <button onClick={() => props.onValidationSucceeded?.('validated-zip', {} as never)}>Finish validation</button>
        <button onClick={props.afterValidationAction?.onClick}>{props.afterValidationAction?.label}</button>
        <button onClick={props.onGoBack}>Go back</button>
        <button onClick={() => props.onDeploySucceeded?.({} as never)}>Finish deployment</button>
        <button onClick={props.onClose}>Close status</button>
      </div>
    );
  },
}));

const sourceOrg = { uniqueId: 'org-a', label: 'UAT' } as SalesforceOrgUi;
const targetOrg = { uniqueId: 'org-b', label: 'Prod' } as SalesforceOrgUi;

function makeItem(fullName: string, lastModifiedDate = '2026-01-01T00:00:00Z') {
  return { type: 'ApexClass', fullName, fileName: `classes/${fullName}.cls`, id: '', lastModifiedDate } as unknown as ListMetadataResult;
}

function makeComponent(fullName: string, status: 'different' | 'onlyInSource'): OrgAlignmentComponentItem {
  return {
    key: `ApexClass:${fullName}`,
    type: 'ApexClass',
    typeLabel: 'Apex Class',
    fullName,
    status,
    isManaged: false,
    sourceItem: makeItem(fullName),
    targetItem: status === 'different' ? makeItem(fullName) : undefined,
    files: [],
    filesLoaded: false,
  };
}

function setTargetItems(items: ListMetadataResult[]) {
  mocks.fetchListMetadataForType.mockResolvedValue({ error: null, items });
}

function renderModal(components: OrgAlignmentComponentItem[]) {
  const onClose = vi.fn();
  render(
    <OrgAlignmentDeployModal
      sourceOrg={sourceOrg}
      targetOrg={targetOrg}
      direction="A_TO_B"
      initialSelectedComponents={components}
      allComponents={components}
      destinationInventoryByType={{ ApexClass: [] }}
      folderTypes={new Set()}
      onClose={onClose}
    />,
  );
  return { onClose, user: userEvent.setup() };
}

const getLastStatusModalProps = (): DeployMetadataToOrgStatusModalProps => mocks.statusModalProps.mock.lastCall?.[0];

describe('OrgAlignmentDeployModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('requires a backup of a component that was created in the target org after the comparison', async () => {
    const component = makeComponent('Helper', 'onlyInSource');
    setTargetItems([makeItem('Helper')]);
    const { user } = renderModal([component]);

    await user.click(screen.getByRole('button', { name: /Continue to Backup/ }));

    expect(await screen.findByText(/Prod has changed since the comparison/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Download Backup/ })).toBeTruthy();
    expect(mocks.fetchListMetadataForType.mock.calls[0][2]).toEqual({ skipRequestCache: true });
  });

  it('does not treat a component Salesforce left out of the backup as backed up', async () => {
    const components = [makeComponent('Returned', 'different'), makeComponent('Omitted', 'different')];
    setTargetItems([makeItem('Returned'), makeItem('Omitted')]);
    mocks.retrieveMetadataChunked.mockResolvedValue({
      zip: new JSZip(),
      fileProperties: [{ type: 'ApexClass', fullName: 'Returned', fileName: 'classes/Returned.cls', content: 'class Returned {}' }],
    });
    const { user } = renderModal(components);
    await user.click(screen.getByRole('button', { name: /Continue to Backup/ }));
    const backupButton = await screen.findByRole('button', { name: /Download Backup/ });
    await waitFor(() => expect(backupButton).toHaveProperty('disabled', false));

    await user.click(backupButton);

    expect(await screen.findByText(/did not return 1 of the components/)).toBeTruthy();
    expect(mocks.saveFile).toHaveBeenCalledTimes(1);
    expect(mocks.retrieveMetadataChunked.mock.calls[0][2]).toMatchObject({ requireCompleteZip: true });
    expect(screen.queryByText('Backup downloaded.')).toBeNull();
  });

  it('deploys the validated package, and reports what was deployed when it is closed', async () => {
    const component = makeComponent('Helper', 'onlyInSource');
    setTargetItems([]);
    const { user, onClose } = renderModal([component]);
    await user.click(screen.getByRole('button', { name: /Continue to Backup/ }));
    await user.click(await screen.findByRole('button', { name: 'Validate Deployment' }));
    expect(getLastStatusModalProps()).toMatchObject({ deployOptions: { checkOnly: true }, packageToDeploy: null });

    await user.click(screen.getByText('Finish validation'));
    await user.click(screen.getByText('Deploy to Prod'));

    await waitFor(() => expect(getLastStatusModalProps().deployOptions.checkOnly).toBe(false));
    expect(getLastStatusModalProps().packageToDeploy).toBe('validated-zip');

    await user.click(screen.getByText('Finish deployment'));
    await user.click(screen.getByText('Close status'));
    expect(onClose.mock.calls[0][0].map(({ key }: OrgAlignmentComponentItem) => key)).toEqual([component.key]);
  });

  it('stops a deployment that would overwrite something created while it was being validated', async () => {
    setTargetItems([]);
    const { user } = renderModal([makeComponent('Helper', 'onlyInSource')]);
    await user.click(screen.getByRole('button', { name: /Continue to Backup/ }));
    await user.click(await screen.findByRole('button', { name: 'Validate Deployment' }));
    await user.click(screen.getByText('Finish validation'));

    setTargetItems([makeItem('Helper')]);
    await user.click(screen.getByText('Deploy to Prod'));

    expect(await screen.findByText(/Nothing was deployed/)).toBeTruthy();
    expect(mocks.statusModalProps.mock.calls.every(([props]) => props.deployOptions.checkOnly)).toBe(true);
  });

  it('asks again when a component changes after deploying without a backup was accepted', async () => {
    setTargetItems([makeItem('Changed')]);
    const { user } = renderModal([makeComponent('Changed', 'different')]);
    await user.click(screen.getByRole('button', { name: /Continue to Backup/ }));
    await screen.findByRole('button', { name: /Download Backup/ });
    const acknowledgment = screen.getByRole('checkbox', { name: /Deploy without downloading a backup/ });
    await waitFor(() => expect(acknowledgment).toHaveProperty('disabled', false));
    await user.click(acknowledgment);
    expect(acknowledgment).toHaveProperty('checked', true);

    setTargetItems([makeItem('Changed', '2026-02-02T00:00:00Z')]);
    await user.click(screen.getByRole('button', { name: 'Validate Deployment' }));

    await waitFor(() =>
      expect(screen.getByRole('checkbox', { name: /Deploy without downloading a backup/ })).toHaveProperty('checked', false),
    );
    expect(mocks.statusModalProps).not.toHaveBeenCalled();
  });

  it('does not deploy when the user goes back while the target org is being checked', async () => {
    setTargetItems([]);
    const { user } = renderModal([makeComponent('Helper', 'onlyInSource')]);
    await user.click(screen.getByRole('button', { name: /Continue to Backup/ }));
    await screen.findByRole('button', { name: 'Validate Deployment' });

    let finishCheck: (value: { error: null; items: ListMetadataResult[] }) => void = () => undefined;
    mocks.fetchListMetadataForType.mockReturnValue(new Promise((resolve) => (finishCheck = resolve)));
    await user.click(screen.getByRole('button', { name: 'Validate Deployment' }));
    await user.click(screen.getByRole('button', { name: 'Back to Components' }));
    await act(async () => finishCheck({ error: null, items: [] }));

    expect(screen.getByRole('button', { name: /Continue to Backup/ })).toBeTruthy();
    expect(mocks.statusModalProps).not.toHaveBeenCalled();
  });
});
