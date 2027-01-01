import { getPicklistValuesForRecordAndRecordType } from '@jetstream/record-form';
import { describeSObject, sobjectOperation } from '@jetstream/shared/data';
import { DescribeGlobalSObjectResult, SalesforceOrgUi, SalesforceRecord } from '@jetstream/types';
import { fireToast } from '@jetstream/ui';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createStore, PrimitiveAtom, Provider } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateRecords } from '../CreateRecords';

vi.hoisted(() => {
  // The `@jetstream/ui` barrel reads `ResizeObserver` while it is being evaluated
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

const mocks = vi.hoisted(() => ({
  selectedOrgState: null as unknown as PrimitiveAtom<SalesforceOrgUi>,
  selectObject: (_sobject: DescribeGlobalSObjectResult) => undefined as void,
  refreshSelected: () => undefined as void,
  formProps: null as {
    sobjectFields: { name: string }[];
    picklistValues: unknown;
    initialModifiedRecord: SalesforceRecord;
    onChange: (record: SalesforceRecord) => void;
  } | null,
  recordTypeProps: null as { selectedItemId?: string; onSelected: (item: { id: string }) => void } | null,
}));

vi.mock('@jetstream/shared/data', () => ({ describeSObject: vi.fn(), sobjectOperation: vi.fn() }));
vi.mock('@jetstream/record-form', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/record-form')>()),
  getPicklistValuesForRecordAndRecordType: vi.fn(),
  UiRecordForm: (props: NonNullable<typeof mocks.formProps>) => {
    mocks.formProps = props;
    return <div data-testid="record-form" />;
  },
}));
vi.mock('@jetstream/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui')>()),
  fireToast: vi.fn(),
  ComboboxWithItems: (props: NonNullable<typeof mocks.recordTypeProps>) => {
    mocks.recordTypeProps = props;
    return null;
  },
  ConnectedSobjectList: ({
    onSelectedSObject,
    onRefreshSelected,
  }: {
    onSelectedSObject: typeof mocks.selectObject;
    onRefreshSelected: typeof mocks.refreshSelected;
  }) => {
    mocks.selectObject = onSelectedSObject;
    mocks.refreshSelected = onRefreshSelected;
    return null;
  },
}));
vi.mock('@jetstream/ui-core', () => ({ RequireMetadataApiBanner: () => null }));
vi.mock('@jetstream/ui-core/shared', () => ({
  handleEditFormErrorResponse: vi.fn(),
  transformEditForm: () => ({ Name: 'Acme' }),
  validateEditForm: () => ({ hasErrors: false, fieldErrors: {}, generalErrors: [] }),
}));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  mocks.selectedOrgState = atom({ uniqueId: 'org-a' } as SalesforceOrgUi);
  return {
    fromAppState: {},
    applicationCookieState: atom({ defaultApiVersion: 'v65.0' }),
    selectedOrgState: mocks.selectedOrgState,
    useOperationAccess: () => ({ allowed: true }),
  };
});
vi.mock('@jetstream/ui/data-history', () => ({ recordSingleRecordAction: vi.fn() }));
vi.mock('../LastCreatedRecord', () => ({ LastCreatedRecord: ({ recordId }: { recordId: string }) => <div>Created {recordId}</div> }));

type DescribeResponse = Awaited<ReturnType<typeof describeSObject>>;

const account = { name: 'Account', label: 'Account' } as DescribeGlobalSObjectResult;
const contact = { name: 'Contact', label: 'Contact' } as DescribeGlobalSObjectResult;

let pendingDescribes: { key: string; resolve: () => void }[];

function setup() {
  const store = createStore();
  render(
    <Provider store={store}>
      <CreateRecords />
    </Provider>,
  );
  return { store };
}

const getSaveButton = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;

describe('CreateRecords', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.formProps = null;
    pendingDescribes = [];
    vi.mocked(describeSObject).mockImplementation(
      (org, name) =>
        new Promise((resolve) => {
          pendingDescribes.push({
            key: `${org.uniqueId}:${name}`,
            resolve: () =>
              resolve({ data: { name, fields: [{ name: `${name}Field` }], recordTypeInfos: [] } } as unknown as DescribeResponse),
          });
        }),
    );
    vi.mocked(getPicklistValuesForRecordAndRecordType).mockImplementation(async ({ sobjectName }) => ({ [sobjectName]: {} }) as never);
  });

  it('loads picklist values the first time an object is selected', async () => {
    setup();
    act(() => mocks.selectObject(account));
    await act(async () => pendingDescribes[0].resolve());

    expect(mocks.formProps?.picklistValues).toEqual({ Account: {} });
    expect(getSaveButton().getAttribute('aria-disabled')).toBeNull();
  });

  describe('refreshing the object list', () => {
    const MASTER = { recordTypeId: 'master', name: 'Master', master: true };
    const PARTNER = { recordTypeId: 'partner', name: 'Partner', master: false };
    const CUSTOMER = { recordTypeId: 'customer', name: 'Customer', master: false };

    interface OrgMetadata {
      /** Picklists are listed with their values */
      fields: Record<string, string[] | null>;
      recordTypeInfos?: (typeof MASTER)[];
    }

    function mockOrg({ fields, recordTypeInfos = [MASTER, PARTNER, CUSTOMER] }: OrgMetadata) {
      const picklists = Object.entries(fields).flatMap(([name, values]) => (values ? [{ name, values }] : []));
      vi.mocked(describeSObject).mockResolvedValue({
        data: {
          name: 'Account',
          fields: Object.entries(fields).map(([name, values]) => ({
            name,
            label: `${name} label`,
            type: name === 'Tags__c' ? 'multipicklist' : values ? 'picklist' : 'string',
          })),
          recordTypeInfos,
        },
      } as unknown as DescribeResponse);
      vi.mocked(getPicklistValuesForRecordAndRecordType).mockResolvedValue(
        Object.fromEntries(picklists.map(({ name, values }) => [name, { values: values.map((value) => ({ value })) }])) as never,
      );
    }

    async function setupEntered(orgMetadata: OrgMetadata, record: SalesforceRecord) {
      mockOrg(orgMetadata);
      setup();
      await act(async () => mocks.selectObject(account));
      await act(async () => mocks.formProps?.onChange(record));
    }

    it('keeps what the user entered', async () => {
      const record = { Name: 'Acme', Rating: 'Hot' };
      await setupEntered({ fields: { Name: null, Rating: ['Hot', 'Cold'] } }, record);
      mockOrg({ fields: { Name: null, Rating: ['Hot'], New__c: null } });
      await act(async () => mocks.refreshSelected());

      expect(mocks.formProps?.sobjectFields.map(({ name }) => name)).toEqual(['Name', 'Rating', 'New__c']);
      expect(mocks.formProps?.initialModifiedRecord).toEqual(record);
      expect(fireToast).not.toHaveBeenCalled();
    });

    it('lets the user know which values were removed', async () => {
      await setupEntered(
        { fields: { Name: null, Rating: ['Hot'], Tags__c: ['a', 'b'], Removed__c: null, NotEntered__c: null, Cleared__c: null } },
        { Name: 'Acme', Rating: 'Hot', Tags__c: 'a;b', Removed__c: 'value', Cleared__c: null },
      );
      mockOrg({ fields: { Name: null, Rating: ['Cold'], Tags__c: ['a'] } });
      await act(async () => mocks.refreshSelected());

      expect(mocks.formProps?.initialModifiedRecord).toEqual({ Name: 'Acme', Tags__c: 'a' });
      expect(vi.mocked(fireToast).mock.calls).toEqual([
        [
          {
            type: 'info',
            message: 'Some values were removed because they are no longer available: Removed__c label, Rating label, Tags__c label',
          },
        ],
      ]);
    });

    it('lets the user know when the selected record type is gone', async () => {
      await setupEntered({ fields: { Name: null } }, { Name: 'Acme' });
      await act(async () => mocks.recordTypeProps?.onSelected({ id: 'partner' }));
      expect(mocks.recordTypeProps?.selectedItemId).toBe('partner');

      mockOrg({ fields: { Name: null }, recordTypeInfos: [MASTER, CUSTOMER] });
      await act(async () => mocks.refreshSelected());

      expect(mocks.recordTypeProps?.selectedItemId).toBe('master');
      expect(mocks.formProps?.initialModifiedRecord).toEqual({ Name: 'Acme' });
      expect(vi.mocked(fireToast).mock.calls).toEqual([
        [{ type: 'warning', message: 'The record type "Partner" is no longer available, so the default was selected instead.' }],
      ]);
    });

    it('says why values were removed when the record type is changed', async () => {
      await setupEntered({ fields: { Name: null, Rating: ['Hot'] } }, { Name: 'Acme', Rating: 'Hot' });
      mockOrg({ fields: { Name: null, Rating: ['Cold'] } });
      await act(async () => mocks.recordTypeProps?.onSelected({ id: 'partner' }));

      expect(mocks.formProps?.initialModifiedRecord).toEqual({ Name: 'Acme' });
      expect(fireToast).toHaveBeenCalledExactlyOnceWith({
        type: 'info',
        message: 'Some values were removed because they are not available for the selected record type: Rating label',
      });
    });
  });

  it('keeps the form when the fields cannot be reloaded', async () => {
    setup();
    act(() => mocks.selectObject(account));
    await act(async () => pendingDescribes[0].resolve());
    await act(async () => mocks.formProps?.onChange({ AccountField: 'value' }));

    vi.mocked(describeSObject).mockRejectedValueOnce(new Error('Expired session'));
    await act(async () => mocks.refreshSelected());

    expect(mocks.formProps?.sobjectFields).toEqual([{ name: 'AccountField' }]);
    expect(mocks.formProps?.initialModifiedRecord).toEqual({ AccountField: 'value' });
    expect(getSaveButton().getAttribute('aria-disabled')).toBeNull();
  });

  it('shows the fields for the last selected object when its describe returns first', async () => {
    setup();
    act(() => mocks.selectObject(account));
    act(() => mocks.selectObject(contact));
    await act(async () => pendingDescribes[1].resolve());
    await act(async () => pendingDescribes[0].resolve());

    expect(mocks.formProps?.sobjectFields).toEqual([{ name: 'ContactField' }]);
    expect(mocks.formProps?.picklistValues).toEqual({ Contact: {} });
  });

  it('does not allow saving until the fields for the selected object are loaded', async () => {
    setup();
    act(() => mocks.selectObject(account));
    await act(async () => pendingDescribes[0].resolve());
    act(() => mocks.selectObject(contact));

    expect(getSaveButton().getAttribute('aria-disabled')).toBe('true');
    await act(async () => pendingDescribes[1].resolve());
    expect(getSaveButton().getAttribute('aria-disabled')).toBeNull();
  });

  it('does not show a record that was created in the prior org', async () => {
    let finishCreate: () => void = () => undefined;
    vi.mocked(sobjectOperation).mockImplementation(
      () => new Promise((resolve) => (finishCreate = () => resolve([{ success: true, id: '001000000000001' }] as never))),
    );
    const { store } = setup();
    act(() => mocks.selectObject(account));
    await act(async () => pendingDescribes[0].resolve());
    fireEvent.click(getSaveButton());

    act(() => store.set(mocks.selectedOrgState, { uniqueId: 'org-b' } as SalesforceOrgUi));
    await act(async () => finishCreate());

    expect(screen.queryByText('Created 001000000000001')).toBeNull();
    expect(sobjectOperation).toHaveBeenCalledTimes(1);
  });
});
