import { describeSObject, invalidateDescribeCache, sobjectOperation } from '@jetstream/shared/data';
import { CloneEditView, Field, SalesforceOrgUi } from '@jetstream/types';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ViewEditCloneRecord } from '../ViewEditCloneRecord';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
  invalidateDescribeCache: vi.fn().mockResolvedValue(undefined),
  describeGlobal: vi.fn().mockResolvedValue({ data: { sobjects: [{ name: 'Account', keyPrefix: '001' }] } }),
  describeSObject: vi.fn(),
  genericRequest: vi.fn().mockResolvedValue({ picklistFieldValues: {} }),
  query: vi.fn().mockResolvedValue({ queryResults: { records: [] } }),
  sobjectOperation: vi.fn(),
}));
vi.mock('@jetstream/ui/data-history', () => ({ recordSingleRecordAction: vi.fn() }));
vi.mock('../../app/MonacoEditor', () => ({ MonacoEditor: () => null }));
vi.mock('../ViewChildRecords', () => ({ ViewChildRecords: () => null }));
vi.mock('../record-utils', () => ({ addRecentRecordToStorage: vi.fn(), removeRecentRecordItem: vi.fn() }));

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;
const RECORD_ID = '001000000000001AAA';

const fields = [
  { name: 'Name', label: 'Name', type: 'string', updateable: true, createable: true, nillable: true, length: 80 },
  { name: 'Amount', label: 'Amount', type: 'currency', updateable: true, createable: true, nillable: true },
] as Field[];

const parentField = {
  name: 'ParentId',
  label: 'Parent',
  type: 'reference',
  referenceTo: ['Account'],
  relationshipName: 'Parent',
  updateable: true,
  createable: true,
  nillable: true,
} as Field;

function setup(initialAction: CloneEditView) {
  const onSave = vi.fn();
  /** Changes the action without changing the key, like ViewEditCloneRecordWrapper */
  function Harness() {
    const [action, setAction] = useState<CloneEditView>(initialAction);
    return (
      <ViewEditCloneRecord
        selectedOrg={org}
        apiVersion="v66.0"
        action={action}
        sobjectName="Account"
        recordId={RECORD_ID}
        onClose={vi.fn()}
        onChangeAction={setAction}
        onSave={onSave}
      />
    );
  }
  render(<Harness />);
  return { onSave };
}

async function clickButton(name: string) {
  const button = await screen.findByRole<HTMLButtonElement>('button', { name });
  await waitFor(() => expect(button.disabled).toBe(false));
  await act(async () => fireEvent.click(button));
}

async function editField(label: string, value: string) {
  const input = await screen.findByLabelText(label);
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
}

function getSavedRecord() {
  const saveCall = vi.mocked(sobjectOperation).mock.calls.find(([, , operation]) => operation === 'update' || operation === 'create');
  return (saveCall?.[3] as { records: Record<string, unknown>[] })?.records[0];
}

describe('ViewEditCloneRecord', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(describeSObject).mockResolvedValue({ data: { fields, childRelationships: [], recordTypeInfos: [] } } as any);
    vi.mocked(sobjectOperation).mockImplementation(async (_org, _sobject, operation) =>
      operation === 'retrieve' ? [{ Id: RECORD_ID, Name: 'Acme', Amount: 5000 }] : ([{ id: RECORD_ID, success: true, errors: [] }] as any),
    );
  });

  it('does not save edits that were discarded with Cancel', async () => {
    setup('view');
    await clickButton('Edit');
    await editField('Name (Name)', 'Discarded');
    await clickButton('Cancel');
    await clickButton('Clone');
    expect((await screen.findByLabelText<HTMLInputElement>('Name (Name)')).value).toBe('Acme');

    await clickButton('Save');

    await waitFor(() => expect(getSavedRecord()).toEqual({ Name: 'Acme', Amount: 5000 }));
  });

  it.each(['edit', 'clone'] as const)('keeps the original value of a number that was edited and undone (%s)', async (action) => {
    setup(action);
    await editField('Amount (Amount)', '6000');
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await editField('Name (Name)', 'Renamed');

    await clickButton('Save');

    await waitFor(() => expect(getSavedRecord()).toBeTruthy());
    const savedRecord = getSavedRecord();
    expect(savedRecord.Name).toBe('Renamed');
    expect('Amount' in savedRecord ? savedRecord.Amount : 'not sent').toBe(action === 'edit' ? 'not sent' : 5000);
  });

  it('keeps showing the edits that will be saved after the fields are reloaded', async () => {
    setup('edit');
    await editField('Name (Name)', 'Renamed');
    await clickButton('Not seeing all fields?');
    await clickButton('Reload Fields');

    expect(invalidateDescribeCache).toHaveBeenCalledWith(org, { sobjects: ['Account'] });
    expect((await screen.findByLabelText<HTMLInputElement>('Name (Name)')).value).toBe('Renamed');
    await clickButton('Save');

    await waitFor(() => expect(getSavedRecord()).toMatchObject({ Name: 'Renamed' }));
  });

  describe('opening a related record', () => {
    const PARENT_ID = '001000000000002AAA';
    let respondToParent: (response: unknown) => void;

    beforeEach(() => {
      vi.mocked(describeSObject).mockResolvedValue({
        data: { fields: [...fields, parentField], childRelationships: [], recordTypeInfos: [] },
      } as any);
      vi.mocked(sobjectOperation).mockImplementation((_org, _sobject, _operation, { ids }: any) =>
        ids[0] === PARENT_ID
          ? (new Promise((resolve) => (respondToParent = resolve)) as any)
          : Promise.resolve([{ Id: RECORD_ID, Name: 'Child', ParentId: PARENT_ID, Parent: { Name: 'Parent record' } }]),
      );
    });

    async function openParent() {
      setup('view');
      await clickButton('Parent record');
      await waitFor(() => expect(respondToParent).toBeTruthy());
    }

    it('ignores the related record when the user went back before it loaded', async () => {
      await openParent();
      await act(async () => fireEvent.click(screen.getByRole('link', { name: new RegExp(RECORD_ID) })));
      expect(await screen.findByText('Child')).toBeTruthy();

      await act(async () => {
        respondToParent([{ Id: PARENT_ID, Name: 'Loaded parent' }]);
        // Several requests follow the record before it would be shown
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      expect(document.body.textContent).not.toContain('Loaded parent');
      expect(screen.getByText('Child')).toBeTruthy();
    });

    it('keeps showing the record when it is related to itself', async () => {
      vi.mocked(sobjectOperation).mockResolvedValue([
        { Id: RECORD_ID, Name: 'Child', ParentId: RECORD_ID, Parent: { Name: 'Parent record' } },
      ] as any);
      setup('view');

      await clickButton('Parent record');

      expect(screen.getByText('Child')).toBeTruthy();
    });

    it('keeps showing the record when going back to an earlier visit of the same record', async () => {
      vi.mocked(sobjectOperation).mockImplementation(async (_org, _sobject, _operation, { ids }: any) => [
        ids[0] === PARENT_ID
          ? { Id: PARENT_ID, Name: 'Loaded parent', ParentId: RECORD_ID, Parent: { Name: 'Back to child' } }
          : { Id: RECORD_ID, Name: 'Child', ParentId: PARENT_ID, Parent: { Name: 'Parent record' } },
      ]);
      setup('view');
      await clickButton('Parent record');
      await clickButton('Back to child');
      expect(await screen.findByText('Child')).toBeTruthy();

      await act(async () => fireEvent.click(screen.getByRole('link', { name: `Account (${RECORD_ID})` })));

      expect(await screen.findByText('Child')).toBeTruthy();
    });

    it('does not keep showing the prior record when the related record fails to load', async () => {
      await openParent();
      await act(async () => respondToParent([{ success: false, errors: [{ message: 'No access', statusCode: 'X', fields: [] }] }]));

      expect(await screen.findByText(/No access/)).toBeTruthy();
      expect(screen.queryByText('Child')).toBeNull();
    });
  });
});
