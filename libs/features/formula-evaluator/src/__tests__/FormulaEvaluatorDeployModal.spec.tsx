import { query } from '@jetstream/shared/data';
import { useProfilesAndPermSets } from '@jetstream/shared/ui-utils';
import { Field, SalesforceOrgUi } from '@jetstream/types';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FormulaEvaluatorDeployModal } from '../deploy/FormulaEvaluatorDeployModal';

// Stable across renders like the real hook, the modal has an effect that depends on the selected layouts
const { layoutData } = vi.hoisted(() => ({ layoutData: { selectedLayoutIds: new Set(), layoutsById: {}, layouts: [] } }));

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
  query: vi.fn(),
}));

vi.mock('@jetstream/shared/ui-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/ui-utils')>()),
  useProfilesAndPermSets: vi.fn(),
  useFetchPageLayouts: () => layoutData,
}));

// The real atoms load the user profile from the server
vi.mock('@jetstream/ui/app-state', async (importOriginal) => {
  const { atom } = await import('jotai');
  return {
    ...(await importOriginal<typeof import('@jetstream/ui/app-state')>()),
    applicationCookieState: atom({ serverUrl: 'http://localhost', defaultApiVersion: 'v66.0' }),
    googleDriveAccessState: atom({ hasGoogleDriveAccess: false, googleShowUpgradeToPro: false }),
  };
});

vi.mock('../deploy/FormulaEvaluatorPermissions', () => ({
  default: ({ selectedProfiles, onSelectedProfileChange }: any) => (
    <button onClick={() => onSelectedProfileChange(['P1'])}>Selected: {selectedProfiles.join(',')}</button>
  ),
}));

const ORG = { uniqueId: 'org-1' } as SalesforceOrgUi;
const FIELD = { name: 'Total__c', label: 'Total', type: 'double', precision: 18, scale: 2 } as Field;

function mockProfiles(profileIds: string[] | null) {
  const profiles = profileIds?.map((id) => ({ id, value: id, label: id })) ?? null;
  vi.mocked(useProfilesAndPermSets).mockReturnValue({
    profiles,
    permissionSets: profileIds ? [] : null,
    profilesAndPermSetsById: Object.fromEntries(
      (profileIds || []).map((id) => [id, { Id: id, IsOwnedByProfile: true, Profile: { Name: id } }]),
    ),
  } as any);
}

function getModal() {
  return (
    <FormulaEvaluatorDeployModal
      selectedOrg={ORG}
      sobject="Account"
      selectedField={FIELD}
      formula="1 + 1"
      numberNullBehaviorState="ZERO"
      onClose={vi.fn()}
    />
  );
}

function getDescription() {
  return screen.getByLabelText(/Field Description/) as HTMLTextAreaElement;
}

describe('FormulaEvaluatorDeployModal', () => {
  beforeEach(() => {
    mockProfiles(['P1']);
    vi.mocked(query).mockReset();
  });

  it('loads the description of an existing field', async () => {
    vi.mocked(query).mockResolvedValue({ queryResults: { records: [{ Metadata: { description: 'Existing' } }] } } as any);
    render(getModal());
    expect(getDescription().disabled).toBe(true);
    await waitFor(() => expect(getDescription().value).toBe('Existing'));
    expect(getDescription().disabled).toBe(false);
  });

  it('warns when the description could not be loaded', async () => {
    vi.mocked(query).mockResolvedValue({ queryResults: { records: [] } } as any);
    render(getModal());
    expect(await screen.findByText(/description could not be loaded/)).toBeTruthy();
  });

  it('keeps working while profiles are refreshed and removes selected profiles that no longer exist', async () => {
    vi.mocked(query).mockResolvedValue({ queryResults: { records: [{ Metadata: { description: null } }] } } as any);
    const { rerender } = render(getModal());
    await waitFor(() => expect(getDescription().disabled).toBe(false));
    fireEvent.click(screen.getByText(/^Field Permissions/));
    fireEvent.click(screen.getByText(/^Selected:/));
    expect(screen.getByText('Selected: P1')).toBeTruthy();

    mockProfiles(null);
    act(() => rerender(getModal()));
    expect(screen.getByText('Selected: P1')).toBeTruthy();

    mockProfiles(['P2']);
    act(() => rerender(getModal()));
    expect(screen.getByText('Selected:')).toBeTruthy();
  });
});
