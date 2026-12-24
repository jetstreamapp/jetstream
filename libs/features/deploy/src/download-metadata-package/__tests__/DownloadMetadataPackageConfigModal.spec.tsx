import { ChangeSet, ListItem, SalesforceOrgUi } from '@jetstream/types';
import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ReactNode, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useChangesetList } from '../../utils/useChangesetList';
import DownloadMetadataPackageConfigModal from '../DownloadMetadataPackageConfigModal';

const { getChangesets } = vi.hoisted(() => ({ getChangesets: vi.fn() }));

const orgA = { uniqueId: 'org-a' } as SalesforceOrgUi;
const orgB = { uniqueId: 'org-b' } as SalesforceOrgUi;

vi.mock('@jetstream/shared/ui-utils', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getChangesetsFromDomParse: getChangesets,
}));
vi.mock('@jetstream/ui', () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  // Like the real picklist, `selectedItemIds` only sets the initial selection
  const Picklist = ({ items, selectedItemIds, onChange }: PicklistProps) => {
    const [selectedIds, setSelectedIds] = useState(selectedItemIds);
    return (
      <div>
        Selected: {selectedIds.join(',')}
        {items.map((item) => (
          <button
            key={item.id}
            onClick={() => {
              setSelectedIds([item.id]);
              onChange([item]);
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
    );
  };
  return {
    FileSelector: () => null,
    Grid: Container,
    GridCol: Container,
    Modal: Container,
    Picklist,
    Spinner: () => null,
    Textarea: Container,
  };
});
vi.mock('@jetstream/ui-core', () => ({
  GroupScopedOrgsCombobox: ({ onSelected }: { onSelected: (org: SalesforceOrgUi) => void }) => (
    <>
      <button onClick={() => onSelected({ uniqueId: 'org-a' } as SalesforceOrgUi)}>Select same org</button>
      <button onClick={() => onSelected({ uniqueId: 'org-b' } as SalesforceOrgUi)}>Switch org</button>
    </>
  ),
  OrgLabelBadge: () => null,
}));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return { salesforceOrgsState: atom([]) };
});

interface PicklistProps {
  items: ListItem<string, ChangeSet>[];
  selectedItemIds: string[];
  onChange: (items: ListItem<string, ChangeSet>[]) => void;
}

describe('DownloadMetadataPackageConfigModal', () => {
  it('clears the selected packages when the org changes', async () => {
    getChangesets.mockResolvedValue([{ name: 'Package A' }]);
    render(
      <DownloadMetadataPackageConfigModal
        selectedOrg={orgA}
        onClose={vi.fn()}
        onDownloadFromManifest={vi.fn()}
        onDownloadFromPackageNames={vi.fn()}
      />,
    );
    const downloadButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Download selected packages' });
    await userEvent.click(await screen.findByRole('button', { name: 'Package A' }));
    expect(screen.getByText('Selected: Package A')).toBeTruthy();
    expect(downloadButton.disabled).toBe(false);

    await userEvent.click(screen.getByRole('button', { name: 'Select same org' }));
    expect(screen.getByText('Selected: Package A')).toBeTruthy();
    expect(downloadButton.disabled).toBe(false);

    await userEvent.click(screen.getByRole('button', { name: 'Switch org' }));

    expect(screen.queryByText('Selected: Package A')).toBeNull();
    expect(downloadButton.disabled).toBe(true);
  });
});

describe('useChangesetList', () => {
  it('ignores a slower response for an org that is no longer selected', async () => {
    const resolveByOrg: Record<string, (changesets: { name: string }[]) => void> = {};
    getChangesets.mockImplementation(({ uniqueId }: SalesforceOrgUi) => new Promise((resolve) => (resolveByOrg[uniqueId] = resolve)));
    const { result, rerender } = renderHook(({ org }) => useChangesetList(org), { initialProps: { org: orgA } });
    rerender({ org: orgB });
    if (!resolveByOrg['org-b']) {
      act(() => void result.current.loadPackages());
    }

    await act(async () => resolveByOrg['org-b']([{ name: 'Package B' }]));
    await act(async () => resolveByOrg['org-a']([{ name: 'Package A' }]));

    expect(result.current.changesetPackages?.map(({ label }) => label)).toEqual(['Package B']);
  });
});
