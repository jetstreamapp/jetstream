import type { SalesforceOrgUi } from '@jetstream/types';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { getTargetOrgBlockReason } from '../migration-ui-utils';
import { MigrationConfirmModal } from '../MigrationConfirmModal';
import { MigrationHome } from '../MigrationHome';

vi.hoisted(() => {
  // The `@jetstream/ui` barrel reads `ResizeObserver` while it is being evaluated
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

vi.mock('@jetstream/ui-core', () => ({
  ConfirmPageChange: () => null,
  OrgLabelBadge: ({ org }: { org: SalesforceOrgUi }) => <span>{org.label}</span>,
  OrgsCombobox: ({ orgs, onSelected }: { orgs: SalesforceOrgUi[]; onSelected: (org: SalesforceOrgUi) => void }) =>
    orgs.map((org) => (
      <button key={org.uniqueId} onClick={() => onSelected(org)}>
        {org.label}
      </button>
    )),
}));
vi.mock('../data/migration-registry', () => ({
  listRuns: async () => [],
  listRecipes: async () => [],
  listIdMapPairs: async () => [],
  getStorageEstimate: async () => ({ usedBytes: null, quotaBytes: null }),
}));
vi.mock('../migration-run-status', () => ({ listActiveRunIds: async () => new Set() }));

function buildOrg(label: string, overrides: Partial<SalesforceOrgUi>) {
  return { uniqueId: label, organizationId: label, label, orgOrganizationType: 'Enterprise Edition', ...overrides } as SalesforceOrgUi;
}

const production = buildOrg('Production', { orgIsSandbox: false });
const developer = buildOrg('Developer', { orgIsSandbox: false, orgOrganizationType: 'Developer Edition' });
const sandbox = buildOrg('UAT', { orgIsSandbox: true });
/** Reading the org failed while it was connected */
const unknown = buildOrg('Unknown', { orgIsSandbox: false, orgOrganizationType: undefined });

afterEach(cleanup);

describe('getTargetOrgBlockReason', () => {
  it('blocks production and Developer Edition, with or without a source', () => {
    expect(getTargetOrgBlockReason(sandbox, production)).toContain('Production is not a sandbox');
    expect(getTargetOrgBlockReason(null, production)).toContain('Production is not a sandbox');
    expect(getTargetOrgBlockReason(production, developer)).toContain('Developer is not a sandbox');
  });

  it('allows a production source, and leaves an org of an unknown kind to the check with the org itself', () => {
    expect(getTargetOrgBlockReason(production, sandbox)).toBeNull();
    expect(getTargetOrgBlockReason(production, unknown)).toBeNull();
    expect(getTargetOrgBlockReason(production, buildOrg('Missing', {}))).toBeNull();
  });

  it('only refuses the source org once production is allowed', () => {
    expect(getTargetOrgBlockReason(sandbox, production, true)).toBeNull();
    expect(getTargetOrgBlockReason(production, production, true)).toBe('The target org must be different from the source org.');
  });
});

describe('package target', () => {
  it('says why a production org cannot be selected, and loads into a sandbox', async () => {
    const onLoadPackage = vi.fn<ComponentProps<typeof MigrationHome>['onLoadPackage']>().mockResolvedValue(undefined);
    await act(async () => {
      render(
        <MigrationHome
          orgs={[production, sandbox]}
          headerActions={null}
          canWrite
          onNew={vi.fn()}
          onOpen={vi.fn()}
          onLoadPackage={onLoadPackage}
        />,
      );
    });
    fireEvent.change(screen.getByTestId('migration-package-input'), { target: { files: [new File([], 'package.zip')] } });
    const getLoadButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Load package' });

    fireEvent.click(screen.getByRole('button', { name: 'Production' }));
    expect(screen.getByText(/Production is not a sandbox/)).toBeTruthy();
    expect(getLoadButton().disabled).toBe(true);
    expect(getLoadButton().title).toContain('Production is not a sandbox');

    fireEvent.click(screen.getByRole('button', { name: 'UAT' }));
    expect(screen.queryByText(/is not a sandbox/)).toBeNull();
    await act(async () => fireEvent.click(getLoadButton()));
    expect(onLoadPackage).toHaveBeenCalledWith(expect.any(File), sandbox, expect.any(Function));
  });
});

describe('production confirmation', () => {
  it.each([
    [1, 'This sets lookups on 1 record in', '1 record needs a decision and will not be written. Its child records are blocked until then.'],
    [
      2,
      'This sets lookups on 2 records in',
      '2 records need a decision and will not be written. Their child records are blocked until then.',
    ],
  ])('counts %i as it should', (count, lookups, decisions) => {
    render(
      <MigrationConfirmModal
        targetOrg={sandbox}
        isProduction={false}
        inserts={0}
        updates={0}
        lookupUpdates={count}
        needsDecision={count}
        pausesAfterFirstBatch={false}
        writesOrphans={false}
        isContinuing={false}
        mayHaveLookupsToSet={false}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );
    expect(document.body.textContent).toContain(lookups);
    expect(document.body.textContent).toContain(decisions);
  });

  it('still asks for the name of a production org', () => {
    const onConfirm = vi.fn();
    render(
      <MigrationConfirmModal
        targetOrg={production}
        isProduction
        inserts={1}
        updates={0}
        lookupUpdates={0}
        needsDecision={0}
        pausesAfterFirstBatch={false}
        writesOrphans={false}
        isContinuing={false}
        mayHaveLookupsToSet={false}
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    );
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Write to Production' });
    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText('Production'), { target: { value: 'production' } });
    fireEvent.click(button);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
