import { getPicklistValuesForRecordAndRecordType, removeUnavailablePicklistValues } from '@jetstream/record-form';
import { describeSObject, sobjectOperation } from '@jetstream/shared/data';
import { DescribeGlobalSObjectResult, SalesforceOrgUi, SalesforceRecord } from '@jetstream/types';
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
}));

vi.mock('@jetstream/shared/data', () => ({ describeSObject: vi.fn(), sobjectOperation: vi.fn() }));
vi.mock('@jetstream/record-form', () => ({
  getPicklistValuesForRecordAndRecordType: vi.fn(),
  removeUnavailablePicklistValues: vi.fn(),
  UiRecordForm: (props: NonNullable<typeof mocks.formProps>) => {
    mocks.formProps = props;
    return <div data-testid="record-form" />;
  },
}));
vi.mock('@jetstream/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui')>()),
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
    expect(getSaveButton().disabled).toBe(false);
  });

  it('keeps what the user entered when the object list is refreshed', async () => {
    vi.mocked(removeUnavailablePicklistValues).mockImplementation((_fields, _picklistValues, record) => ({
      record,
      fieldsWithClearedValues: [],
    }));
    const describe = (names: string[]) =>
      ({ data: { name: 'Account', fields: names.map((name) => ({ name })), recordTypeInfos: [] } }) as unknown as DescribeResponse;
    vi.mocked(describeSObject).mockResolvedValueOnce(describe(['Name', 'Removed__c']));
    setup();
    await act(async () => mocks.selectObject(account));
    await act(async () => mocks.formProps?.onChange({ Name: 'Acme', Removed__c: 'value' }));

    vi.mocked(describeSObject).mockResolvedValueOnce(describe(['Name', 'New__c']));
    await act(async () => mocks.refreshSelected());

    expect(mocks.formProps?.sobjectFields).toEqual([{ name: 'Name' }, { name: 'New__c' }]);
    expect(mocks.formProps?.initialModifiedRecord).toEqual({ Name: 'Acme' });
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
    expect(getSaveButton().disabled).toBe(false);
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

    expect(getSaveButton().disabled).toBe(true);
    await act(async () => pendingDescribes[1].resolve());
    expect(getSaveButton().disabled).toBe(false);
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
