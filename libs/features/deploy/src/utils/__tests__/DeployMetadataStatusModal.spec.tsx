/* eslint-disable import/first -- vi.mock calls must be evaluated before the modules they intercept are imported */
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
  deployAccess: { allowed: true } as { allowed: boolean; deniedReason?: string },
  cancelDeploy: vi.fn(),
  confirm: vi.fn(),
  confirmQuickDeploy: vi.fn(),
}));

vi.mock('@jetstream/ui/app-state', () => ({
  useOperationAccess: () => mocks.deployAccess,
}));

vi.mock('@jetstream/shared/data', () => ({
  cancelDeploy: mocks.cancelDeploy,
}));

vi.mock('@jetstream/ui-core', () => ({
  ConfirmPageChange: () => null,
  DeployMetadataProgressSummary: () => null,
  OrgLabelBadge: ({ org }: { org: { label: string } }) => <span>{org.label}</span>,
}));

vi.mock('@jetstream/ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ConfirmationModalPromise: mocks.confirm,
}));

vi.mock('../quick-deploy.utils', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  confirmQuickDeploy: mocks.confirmQuickDeploy,
}));

import { DeployResult, SalesforceOrgUi } from '@jetstream/types';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import DeployMetadataStatusModal, { DeployMetadataStatusModalProps } from '../DeployMetadataStatusModal';

const DENIED_REASON = 'Your Jetstream access does not include deploying metadata or changing configuration.';
const DEPLOY_ID = '0Afaj00000tBKlJCAW';

const org = { uniqueId: '00D-005', label: 'Dev Org', instanceUrl: 'https://example.my.salesforce.com' } as SalesforceOrgUi;

function getResults(overrides: Partial<DeployResult> = {}): DeployResult {
  return {
    id: DEPLOY_ID,
    checkOnly: true,
    completedDate: new Date().toISOString(),
    createdBy: '005',
    createdByName: 'Test User',
    createdDate: new Date().toISOString(),
    done: true,
    lastModifiedDate: new Date().toISOString(),
    numberComponentErrors: 0,
    numberComponentsDeployed: 1,
    numberComponentsTotal: 1,
    numberTestErrors: 0,
    numberTestsCompleted: 1,
    numberTestsTotal: 1,
    runTestsEnabled: true,
    startDate: new Date().toISOString(),
    status: 'Succeeded',
    success: true,
    ...overrides,
  };
}

function setup(props: Partial<DeployMetadataStatusModalProps> = {}) {
  return render(
    <DeployMetadataStatusModal
      destinationOrg={org}
      deployStatusUrl={null}
      loading={false}
      status="idle"
      results={null}
      lastChecked={null}
      errorMessage={null}
      hasError={false}
      getStatusValue={() => 'Deploying metadata to destination org'}
      onClose={vi.fn()}
      {...props}
    />,
  );
}

const queryQuickDeployButton = () => screen.queryByRole('button', { name: /quick deploy/i });
const queryCancelButton = () => screen.queryByRole('button', { name: /cancel deployment|canceling/i });

const isAriaDisabled = (element: HTMLElement | null) => element?.getAttribute('aria-disabled') === 'true';

/** Text of the elements referenced by aria-describedby - where DisabledReasonButton puts its disabled reason */
function getDescription(element: HTMLElement | null) {
  return (element?.getAttribute('aria-describedby') || '')
    .split(' ')
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent)
    .join(' ');
}

beforeEach(() => {
  mocks.deployAccess = { allowed: true };
  mocks.cancelDeploy.mockReset();
  mocks.confirm.mockReset();
  mocks.confirmQuickDeploy.mockReset();
});

describe('DeployMetadataStatusModal - Quick Deploy', () => {
  it('offers Quick Deploy for a succeeded validation', () => {
    setup({ results: getResults(), onQuickDeploy: vi.fn() });
    expect(queryQuickDeployButton()).toBeTruthy();
    expect(isAriaDisabled(queryQuickDeployButton())).toBe(false);
    expect(screen.getByTestId('quick-deploy-expiration')).toBeTruthy();
  });

  it.each([
    ['a deployment that was not a validation', { checkOnly: false }],
    ['a failed validation', { status: 'Failed' as const, success: false }],
    ['a validation that is not done', { done: false, status: 'InProgress' as const }],
  ])('does not offer Quick Deploy for %s', (_, overrides) => {
    setup({ results: getResults(overrides), onQuickDeploy: vi.fn() });
    expect(queryQuickDeployButton()).toBeNull();
  });

  it('does not offer Quick Deploy when the caller does not support it', () => {
    setup({ results: getResults() });
    expect(queryQuickDeployButton()).toBeNull();
  });

  it('does not offer Quick Deploy while loading', () => {
    setup({ results: getResults(), loading: true, onQuickDeploy: vi.fn() });
    expect(queryQuickDeployButton()).toBeNull();
  });

  it('disables Quick Deploy with the denied reason when metadata deploys are not allowed', async () => {
    mocks.deployAccess = { allowed: false, deniedReason: DENIED_REASON };
    const onQuickDeploy = vi.fn();
    setup({ results: getResults(), onQuickDeploy });

    const button = queryQuickDeployButton();
    expect(isAriaDisabled(button)).toBe(true);
    expect(getDescription(button)).toBe(DENIED_REASON);

    await userEvent.click(button!);
    expect(mocks.confirmQuickDeploy).not.toHaveBeenCalled();
    expect(onQuickDeploy).not.toHaveBeenCalled();
  });

  it('does not offer Quick Deploy when the validation ran no tests, and says why', () => {
    setup({ results: getResults({ runTestsEnabled: false, numberTestsTotal: 0 }), onQuickDeploy: vi.fn() });
    expect(queryQuickDeployButton()).toBeNull();
    expect(screen.queryByTestId('quick-deploy-expiration')).toBeNull();
    expect(screen.getByTestId('quick-deploy-no-tests')).toBeTruthy();
  });

  it('quick deploys once after confirmation and stays locked', async () => {
    mocks.confirmQuickDeploy.mockResolvedValue(true);
    const onQuickDeploy = vi.fn();
    const results = getResults();
    setup({ results, onQuickDeploy });

    await userEvent.click(queryQuickDeployButton()!);
    await waitFor(() => expect(onQuickDeploy).toHaveBeenCalledWith(results));
    expect(isAriaDisabled(queryQuickDeployButton())).toBe(true);

    await userEvent.click(queryQuickDeployButton()!);
    expect(mocks.confirmQuickDeploy).toHaveBeenCalledTimes(1);
    expect(onQuickDeploy).toHaveBeenCalledTimes(1);
  });

  it('unlocks Quick Deploy when the user backs out of the confirmation', async () => {
    mocks.confirmQuickDeploy.mockResolvedValue(false);
    const onQuickDeploy = vi.fn();
    setup({ results: getResults(), onQuickDeploy });

    await userEvent.click(queryQuickDeployButton()!);
    await waitFor(() => expect(isAriaDisabled(queryQuickDeployButton())).toBe(false));
    expect(onQuickDeploy).not.toHaveBeenCalled();
  });
});

describe('DeployMetadataStatusModal - Cancel', () => {
  const inProgress = { loading: true, status: 'adding' as const, deployId: DEPLOY_ID };

  it('offers Cancel while a deployment is in progress', () => {
    setup({ ...inProgress, results: getResults({ done: false, status: 'InProgress' }) });
    expect(queryCancelButton()?.textContent).toContain('Cancel Deployment');
    expect(isAriaDisabled(queryCancelButton())).toBe(false);
  });

  it('offers Cancel before the first status check has returned', () => {
    setup({ ...inProgress, results: null });
    expect(queryCancelButton()).toBeTruthy();
  });

  it('does not offer Cancel without a deployment id', () => {
    setup({ ...inProgress, deployId: null, results: null });
    expect(queryCancelButton()).toBeNull();
  });

  it.each(['Finalizing', 'FinalizingFailed'] as const)('does not offer Cancel once the deployment is %s', (status) => {
    setup({ ...inProgress, results: getResults({ done: false, status }) });
    expect(queryCancelButton()).toBeNull();
  });

  it('does not offer Cancel after the deployment finishes', () => {
    setup({ deployId: DEPLOY_ID, results: getResults() });
    expect(queryCancelButton()).toBeNull();
  });

  it('shows a disabled Canceling state while Salesforce cancels', () => {
    setup({ ...inProgress, results: getResults({ done: false, status: 'Canceling' }) });
    expect(queryCancelButton()?.textContent).toContain('Canceling...');
    expect(isAriaDisabled(queryCancelButton())).toBe(true);
    expect(screen.getByText('Canceling deployment')).toBeTruthy();
  });

  it('disables Cancel with the denied reason when metadata deploys are not allowed', async () => {
    mocks.deployAccess = { allowed: false, deniedReason: DENIED_REASON };
    setup({ ...inProgress, results: getResults({ done: false, status: 'InProgress' }) });

    const button = queryCancelButton();
    expect(isAriaDisabled(button)).toBe(true);
    expect(getDescription(button)).toBe(DENIED_REASON);
    await userEvent.click(button!);
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('requests cancellation after confirmation', async () => {
    mocks.confirm.mockResolvedValue(true);
    mocks.cancelDeploy.mockResolvedValue({ done: false, id: DEPLOY_ID });
    setup({ ...inProgress, results: getResults({ done: false, status: 'InProgress' }) });

    await userEvent.click(queryCancelButton()!);
    await waitFor(() => expect(mocks.cancelDeploy).toHaveBeenCalledWith(org, DEPLOY_ID));
    expect(queryCancelButton()?.textContent).toContain('Canceling...');
  });

  it('shows a non-fatal message when the cancel loses the race with completion', async () => {
    mocks.confirm.mockResolvedValue(true);
    mocks.cancelDeploy.mockRejectedValue(new Error('INVALID_ID_FIELD: Deployment already completed'));
    setup({ ...inProgress, results: getResults({ done: false, status: 'InProgress' }) });

    await userEvent.click(queryCancelButton()!);
    expect(await screen.findByText(/The deployment could not be canceled: Deployment already completed/)).toBeTruthy();
    expect(queryCancelButton()?.textContent).toContain('Cancel Deployment');
  });

  it('shows a dedicated canceled state instead of an error, even without details', () => {
    setup({
      results: getResults({
        checkOnly: false,
        status: 'Canceled',
        success: false,
        canceledByName: 'Test User',
        details: '' as unknown as DeployResult['details'],
      }),
      errorMessage: 'should not be shown',
    });
    // Once visibly and once in the assistive live region
    expect(screen.getAllByText('This deployment was canceled')).toHaveLength(2);
    expect(screen.getByText('Canceled by Test User')).toBeTruthy();
    expect(screen.queryByText('should not be shown')).toBeNull();
  });
});

describe('DeployMetadataStatusModal - closing while a deployment runs', () => {
  const inProgress = { loading: true, status: 'adding' as const, results: getResults({ done: false, status: 'InProgress' }) };
  // The footer button, not the header's icon button of the same name
  const getCloseButton = () =>
    screen.getAllByRole('button', { name: 'Close' }).find((button) => button.classList.contains('slds-button_brand'));
  const getGoBackButton = () => screen.getByRole('button', { name: /go back/i });

  it('keeps Close and Go Back disabled for a deployment this window started', () => {
    setup({ ...inProgress, onGoBack: vi.fn() });
    expect((getCloseButton() as HTMLButtonElement).disabled).toBe(true);
    expect((getGoBackButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('lets the user close or go back when it is only watching the deployment', async () => {
    const onClose = vi.fn();
    const onGoBack = vi.fn();
    setup({ ...inProgress, deployId: DEPLOY_ID, allowCloseWhileLoading: true, onClose, onGoBack });

    await userEvent.click(getGoBackButton());
    await userEvent.click(getCloseButton()!);
    expect(onGoBack).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    // The deployment is still running, so it can still be canceled from here
    expect(queryCancelButton()).toBeTruthy();
  });
});
