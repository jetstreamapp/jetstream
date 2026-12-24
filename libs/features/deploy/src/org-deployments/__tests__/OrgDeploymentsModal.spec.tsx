import { SalesforceOrgUi } from '@jetstream/types';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import OrgDeploymentsModal from '../OrgDeploymentsModal';

const mocks = vi.hoisted(() => ({ cancelDeploy: vi.fn(), fetchOrgDeployments: vi.fn() }));

vi.mock('@jetstream/shared/data', () => ({ cancelDeploy: mocks.cancelDeploy }));
vi.mock('@jetstream/shared/ui-utils', () => ({ isBrowserExtension: () => false, isCanvasApp: () => false }));
vi.mock('@jetstream/ui', () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const Empty = () => null;
  return {
    ComboboxWithItems: Empty,
    ConfirmationModalPromise: vi.fn().mockResolvedValue(true),
    EmptyState: Empty,
    FileDownloadModal: Empty,
    fireToast: vi.fn(),
    Grid: Container,
    GridCol: Container,
    Icon: Empty,
    Modal: Container,
    OpenRoadIllustration: Empty,
    ScopedNotification: Container,
    Spinner: Empty,
  };
});
vi.mock('@jetstream/ui-core', () => ({
  fromJetstreamEvents: {},
  GroupScopedOrgsCombobox: ({ onSelected }: { onSelected: (org: SalesforceOrgUi) => void }) => (
    <button onClick={() => onSelected({ uniqueId: 'org-b' } as SalesforceOrgUi)}>Switch org</button>
  ),
}));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return { fromAppState: { applicationCookieState: atom({}), salesforceOrgsState: atom([]) }, googleDriveAccessState: atom({}) };
});
vi.mock('../../utils/deploy-metadata.utils', () => ({ getHistory: vi.fn().mockResolvedValue([]) }));
vi.mock('../../utils/quick-deploy.utils', () => ({ getQuickDeployedValidationIds: () => new Set() }));
vi.mock('../../utils/QuickDeployStatusModal', () => ({ default: () => null }));
vi.mock('../../utils/useCancelDeploy', () => ({ stripSalesforceErrorCode: (message: string) => message }));
vi.mock('../OrgDeploymentDetailsModal', () => ({ default: () => null }));
vi.mock('../PackageXmlModal', () => ({ default: () => null }));
vi.mock('../org-deployments.utils', () => ({
  fetchLatestDeploymentCompletedDate: vi.fn().mockResolvedValue(null),
  fetchOrgDeployments: mocks.fetchOrgDeployments,
  getOrgDeploymentQuickDeployState: () => ({}),
  isRunningDeployment: () => false,
  ORG_DEPLOYMENTS_FILTERS: [],
}));
vi.mock('../OrgDeploymentsTable', () => ({
  default: ({ rows, onCancel }: { rows: { id: string }[]; onCancel: (row: object) => void }) => (
    <div>
      {rows.map((row) => (
        <button key={row.id} onClick={() => onCancel(row)}>
          Cancel {row.id}
        </button>
      ))}
    </div>
  ),
  toOrgDeploymentRow: (record: { Id: string }) => ({ id: record.Id, record, createdDate: new Date(), createdByName: 'User' }),
}));

describe('OrgDeploymentsModal', () => {
  it('reloads the selected org when the org changed while a deployment was being canceled', async () => {
    let resolveCancel: () => void = () => undefined;
    mocks.cancelDeploy.mockReturnValue(new Promise<void>((resolve) => (resolveCancel = resolve)));
    mocks.fetchOrgDeployments.mockImplementation(async (org: SalesforceOrgUi) => [{ Id: `deployment-${org.uniqueId}` }]);
    const user = userEvent.setup();
    render(<OrgDeploymentsModal initialOrg={{ uniqueId: 'org-a' } as SalesforceOrgUi} onClose={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: 'Cancel deployment-org-a' }));
    await waitFor(() => expect(mocks.cancelDeploy).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Switch org' }));
    await screen.findByRole('button', { name: 'Cancel deployment-org-b' });
    mocks.fetchOrgDeployments.mockClear();
    await act(async () => resolveCancel());

    await waitFor(() => expect(mocks.fetchOrgDeployments).toHaveBeenCalledTimes(1));
    expect(mocks.fetchOrgDeployments.mock.calls[0][0].uniqueId).toBe('org-b');
    expect(screen.getByRole('button', { name: 'Cancel deployment-org-b' })).toBeTruthy();
  });
});
