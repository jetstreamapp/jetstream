import { queryWithCache, readMetadata } from '@jetstream/shared/data';
import { SalesforceOrgUi } from '@jetstream/types';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LoadRecordsAssignmentRules } from '../LoadRecordsAssignmentRules';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
  queryWithCache: vi.fn(),
  readMetadata: vi.fn(),
}));

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;

async function renderWithRules(rules: { Id: string; Name: string; Active: boolean }[]) {
  vi.mocked(queryWithCache).mockResolvedValue({ data: { queryResults: { records: rules } } } as never);
  const onAssignmentRule = vi.fn();
  const view = render(<LoadRecordsAssignmentRules selectedOrg={org} selectedSObject="Lead" onAssignmentRule={onAssignmentRule} />);
  const checkbox = screen.getByRole('checkbox', { name: /Use Assignment Rules/ });
  await waitFor(() => expect((checkbox as HTMLInputElement).disabled).toBe(false));
  return { ...view, onAssignmentRule, checkbox };
}

describe('LoadRecordsAssignmentRules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('only shows the picklist once the option is checked, with the active rule selected', async () => {
    const { checkbox, onAssignmentRule } = await renderWithRules([
      { Id: 'rule-1', Name: 'Old', Active: false },
      { Id: 'rule-2', Name: 'Current', Active: true },
    ]);

    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: /View rule/ })).toBeNull();
    expect(onAssignmentRule).toHaveBeenLastCalledWith({ assignmentRuleId: null, isRuleMissing: false });

    fireEvent.click(checkbox);

    expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('Current (Active)');
    expect(onAssignmentRule).toHaveBeenLastCalledWith({ assignmentRuleId: 'rule-2', isRuleMissing: false });
  });

  it('selects the only rule even if it is inactive', async () => {
    const { checkbox, onAssignmentRule } = await renderWithRules([{ Id: 'rule-1', Name: 'Only', Active: false }]);
    fireEvent.click(checkbox);
    expect(onAssignmentRule).toHaveBeenLastCalledWith({ assignmentRuleId: 'rule-1', isRuleMissing: false });
  });

  it('reports a missing rule until one of several inactive rules is chosen', async () => {
    const { checkbox, onAssignmentRule } = await renderWithRules([
      { Id: 'rule-1', Name: 'First', Active: false },
      { Id: 'rule-2', Name: 'Second', Active: false },
    ]);
    fireEvent.click(checkbox);

    expect(screen.getByText('Select an assignment rule before starting the load.')).toBeTruthy();
    expect(onAssignmentRule).toHaveBeenLastCalledWith({ assignmentRuleId: null, isRuleMissing: true });

    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByText('Second (Inactive)'));
    expect(onAssignmentRule).toHaveBeenLastCalledWith({ assignmentRuleId: 'rule-2', isRuleMissing: false });
  });

  it('clears the selection when the object changes to one without assignment rules', async () => {
    const { checkbox, onAssignmentRule, rerender } = await renderWithRules([{ Id: 'rule-1', Name: 'Only', Active: true }]);
    fireEvent.click(checkbox);
    rerender(<LoadRecordsAssignmentRules selectedOrg={org} selectedSObject="Account" onAssignmentRule={onAssignmentRule} />);
    expect(onAssignmentRule).toHaveBeenLastCalledWith({ assignmentRuleId: null, isRuleMissing: false });
  });

  it('reads the steps only when they are opened', async () => {
    vi.mocked(readMetadata).mockResolvedValue([
      { assignmentRule: { fullName: 'Only', ruleEntry: { assignedTo: 'Fancy_Q', assignedToType: 'Queue' } } },
    ]);
    const { checkbox } = await renderWithRules([{ Id: 'rule-1', Name: 'Only', Active: true }]);
    fireEvent.click(checkbox);
    expect(readMetadata).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'View rule Only' }));

    expect(await screen.findByText('Matches every record')).toBeTruthy();
    expect(screen.getByText('Fancy_Q')).toBeTruthy();
    expect(readMetadata).toHaveBeenCalledWith(org, 'AssignmentRules', ['Lead']);
  });

  it('keeps the option usable when the steps cannot be read', async () => {
    vi.mocked(readMetadata).mockRejectedValue(new Error('INSUFFICIENT_ACCESS'));
    const { checkbox, onAssignmentRule } = await renderWithRules([{ Id: 'rule-1', Name: 'Only', Active: true }]);
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: 'View rule Only' }));
    expect(await screen.findByText(/Could not load the rule details/)).toBeTruthy();

    expect(onAssignmentRule).toHaveBeenLastCalledWith({ assignmentRuleId: 'rule-1', isRuleMissing: false });
  });
});
