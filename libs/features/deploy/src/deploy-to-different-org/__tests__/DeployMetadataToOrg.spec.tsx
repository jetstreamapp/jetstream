import { DeployMetadataTableRow, SalesforceOrgUi } from '@jetstream/types';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeployMetadataToOrg from '../DeployMetadataToOrg';
import type { DeployMetadataToOrgConfigModalProps } from '../DeployMetadataToOrgConfigModal';

const { checkOrgHealth } = vi.hoisted(() => ({ checkOrgHealth: vi.fn() }));

vi.mock('@jetstream/shared/data', () => ({ checkOrgHealth }));
vi.mock('@jetstream/ui', () => ({ FileDownloadModal: () => null, Icon: () => null }));
vi.mock('@jetstream/ui-core', () => ({ fromJetstreamEvents: {} }));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return { applicationCookieState: atom({}), googleDriveAccessState: atom({}), useOperationAccess: () => ({ allowed: true }) };
});
vi.mock('../../utils/deploy-metadata.utils', () => ({ convertRowsToMapOfListMetadataResults: () => ({}) }));
vi.mock('../DeployMetadataToOrgStatusModal', () => ({ default: () => <div>Deployment started</div> }));
vi.mock('../DeployMetadataToOrgConfigModal', () => ({
  default: ({ isCheckingDestinationOrg, destinationOrgConnectionError, onClose, onDeploy }: DeployMetadataToOrgConfigModalProps) => (
    <div>
      {isCheckingDestinationOrg && 'Checking'}
      {destinationOrgConnectionError && 'Connection error'}
      <button onClick={onClose}>Cancel</button>
      <button onClick={() => onDeploy({ uniqueId: 'destination' } as SalesforceOrgUi, {})}>Deploy</button>
    </div>
  ),
}));

const org = { uniqueId: 'source' } as SalesforceOrgUi;

async function renderAndDeploy() {
  const user = userEvent.setup();
  render(<DeployMetadataToOrg selectedOrg={org} loading={false} selectedRows={new Set([{} as DeployMetadataTableRow])} />);
  await user.click(screen.getByRole('button', { name: 'Deploy to Different Org' }));
  await user.click(screen.getByRole('button', { name: 'Deploy' }));
  return user;
}

describe('DeployMetadataToOrg', () => {
  let resolveHealthCheck: () => void;
  let rejectHealthCheck: (error: Error) => void;

  beforeEach(() => {
    checkOrgHealth.mockReset().mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          resolveHealthCheck = resolve;
          rejectHealthCheck = reject;
        }),
    );
  });

  it('starts the deployment after the destination org was checked', async () => {
    await renderAndDeploy();
    expect(screen.getByText(/Checking/)).toBeTruthy();
    expect(screen.queryByText('Deployment started')).toBeNull();

    await act(async () => resolveHealthCheck());

    expect(screen.getByText('Deployment started')).toBeTruthy();
  });

  it('does not deploy when the config modal is closed while the destination org is being checked', async () => {
    const user = await renderAndDeploy();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    await act(async () => resolveHealthCheck());

    expect(screen.queryByText('Deployment started')).toBeNull();
  });

  it('shows an error and allows another attempt when the destination org is not connected', async () => {
    await renderAndDeploy();

    await act(async () => rejectHealthCheck(new Error('expired')));

    expect(screen.getByText(/Connection error/)).toBeTruthy();
    expect(screen.queryByText(/Checking/)).toBeNull();
    expect(screen.queryByText('Deployment started')).toBeNull();
  });
});
