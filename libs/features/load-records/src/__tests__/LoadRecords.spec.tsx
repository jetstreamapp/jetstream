import { DescribeGlobalSObjectResult, FieldWithRelatedEntities, SalesforceOrgUi } from '@jetstream/types';
import { fromLoadRecordsState } from '@jetstream/ui-core';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LoadRecords } from '../LoadRecords';

/** Field fetches are held open so the tests control the order they resolve in */
const { fieldRequests } = vi.hoisted(() => ({
  fieldRequests: [] as { sobject: string; resolve: (fields: any[]) => void; reject: (error: Error) => void }[],
}));

vi.mock('@jetstream/ui-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui-core')>()),
  ViewDataHistoryLink: () => null,
  getFieldMetadata: vi.fn(
    (_org: SalesforceOrgUi, sobject: string) =>
      new Promise((resolve, reject) => {
        fieldRequests.push({ sobject, resolve, reject });
      }),
  ),
}));

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  invalidateDescribeCache: vi.fn(async () => undefined),
}));

vi.mock('@jetstream/ui/app-state', async (importOriginal) => {
  const { atom } = await import('jotai');
  return {
    ...(await importOriginal<typeof import('@jetstream/ui/app-state')>()),
    selectedOrgState: atom({ uniqueId: 'org-1', label: 'Org 1' }),
    selectedOrgType: atom('Developer'),
    applicationCookieState: atom({}),
    googleDriveAccessState: atom({ hasGoogleDriveAccess: false, googleShowUpgradeToPro: false }),
    useCanAccessTool: () => true,
    useCanPerformOperation: () => true,
  };
});

vi.mock('../steps/SelectObjectAndFile', () => ({
  default: ({ onRefreshSelectedSobject }: any) => (
    <button data-testid="select-step" onClick={onRefreshSelectedSobject}>
      Refresh objects
    </button>
  ),
}));
vi.mock('../steps/FieldMapping', () => ({
  default: ({ fields, onRefreshFields }: any) => (
    <button data-testid="mapping-step" onClick={onRefreshFields}>
      {fields.map(({ name }: any) => name).join(',')}
    </button>
  ),
}));
vi.mock('../steps/PerformLoad', () => ({ default: () => null }));
vi.mock('../steps/PerformLoadCustomMetadata', () => ({ default: () => null }));

function buildField(name: string): FieldWithRelatedEntities {
  return { name, label: name, type: 'string' } as unknown as FieldWithRelatedEntities;
}

function renderPage() {
  const store = createStore();
  store.set(fromLoadRecordsState.inputFileDataState, [{ Name: 'a', Industry: 'b' }]);
  store.set(fromLoadRecordsState.inputFileHeaderState, ['Name', 'Industry']);
  render(
    <Provider store={store}>
      <MemoryRouter>
        <LoadRecords />
      </MemoryRouter>
    </Provider>,
  );
  return {
    store,
    selectObject: (name: string) =>
      act(async () => store.set(fromLoadRecordsState.selectedSObjectState, { name, label: name } as DescribeGlobalSObjectResult)),
    getMappedFields: () => Object.values(store.get(fromLoadRecordsState.fieldMappingState)).map(({ targetField }) => targetField),
  };
}

const nextButton = () => screen.getByTestId<HTMLButtonElement>('next-step-button');

describe('LoadRecords', () => {
  beforeEach(() => {
    fieldRequests.length = 0;
  });

  it('ignores fields that arrive after a different object was selected', async () => {
    const { selectObject, getMappedFields } = renderPage();
    await selectObject('Account');
    await selectObject('Contact');
    expect(fieldRequests.map(({ sobject }) => sobject)).toEqual(['Account', 'Contact']);

    await act(async () => fieldRequests[1].resolve([buildField('Name')]));
    await act(async () => fieldRequests[0].resolve([buildField('Industry')]));

    expect(getMappedFields()).toEqual(['Name', null]);
  });

  it('does not offer the prior object fields when fields for the new object fail to load', async () => {
    const { selectObject, getMappedFields } = renderPage();
    await selectObject('Account');
    await act(async () => fieldRequests[0].resolve([buildField('Industry')]));
    expect(getMappedFields()).toEqual([null, 'Industry']);

    await selectObject('Contact');
    await act(async () => fieldRequests[1].reject(new Error('failed')));
    expect(getMappedFields()).toEqual([null, null]);
  });

  it('keeps the mapping the user configured when fields are reloaded', async () => {
    const { store, selectObject } = renderPage();
    await selectObject('Account');
    await act(async () => fieldRequests[0].resolve([buildField('Name'), buildField('Industry')]));
    await waitFor(() => expect(nextButton().getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(nextButton());

    const userMapping = { ...store.get(fromLoadRecordsState.fieldMappingState) };
    userMapping.Name = { ...userMapping.Name, targetField: null } as typeof userMapping.Name;
    act(() => store.set(fromLoadRecordsState.fieldMappingState, userMapping));

    await act(async () => fireEvent.click(screen.getByTestId('mapping-step')));
    await act(async () => fieldRequests[1].resolve([buildField('Name'), buildField('Industry'), buildField('New__c')]));

    expect(screen.getByTestId('mapping-step').textContent).toBe('Name,Industry,New__c');
    expect(store.get(fromLoadRecordsState.fieldMappingState)).toEqual(userMapping);
  });

  it('maps new fields when the object list is refreshed before the mapping was reviewed', async () => {
    const { selectObject, getMappedFields } = renderPage();
    await selectObject('Account');
    await act(async () => fieldRequests[0].resolve([buildField('Name')]));
    expect(getMappedFields()).toEqual(['Name', null]);

    await act(async () => fireEvent.click(screen.getByTestId('select-step')));
    await act(async () => fieldRequests[1].resolve([buildField('Name'), buildField('Industry')]));

    expect(getMappedFields()).toEqual(['Name', 'Industry']);
  });

  it('keeps the mapping the user configured when they go back and refresh the object list', async () => {
    const { store, selectObject } = renderPage();
    await selectObject('Account');
    await act(async () => fieldRequests[0].resolve([buildField('Name'), buildField('Industry')]));
    await waitFor(() => expect(nextButton().getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(nextButton());
    const userMapping = { ...store.get(fromLoadRecordsState.fieldMappingState) };
    userMapping.Name = { ...userMapping.Name, targetField: null } as typeof userMapping.Name;
    act(() => store.set(fromLoadRecordsState.fieldMappingState, userMapping));
    fireEvent.click(screen.getByTestId('prev-step-button'));

    await act(async () => fireEvent.click(screen.getByTestId('select-step')));
    await act(async () => fieldRequests[1].resolve([buildField('Name'), buildField('Industry'), buildField('New__c')]));

    expect(store.get(fromLoadRecordsState.fieldMappingState)).toEqual(userMapping);
  });

  it('maps a new file when the object list was refreshed after starting over', async () => {
    const { store, selectObject, getMappedFields } = renderPage();
    await selectObject('Account');
    await act(async () => fieldRequests[0].resolve([buildField('Name')]));
    await waitFor(() => expect(nextButton().getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(nextButton());
    fireEvent.click(screen.getByTestId('start-over-button'));

    await selectObject('Contact');
    await act(async () => fieldRequests[1].resolve([buildField('Name')]));
    await act(async () => fireEvent.click(screen.getByTestId('select-step')));
    await act(async () => fieldRequests[2].resolve([buildField('Name')]));
    await act(async () => {
      store.set(fromLoadRecordsState.inputFileDataState, [{ Name: 'a' }]);
      store.set(fromLoadRecordsState.inputFileHeaderState, ['Name']);
    });

    expect(getMappedFields()).toEqual(['Name']);
  });

  it('removes the chosen attachment file when starting over', async () => {
    const { store } = renderPage();
    act(() => {
      store.set(fromLoadRecordsState.inputZipFileDataState, new ArrayBuffer(1));
      store.set(fromLoadRecordsState.inputZipFilenameState, 'files.zip');
    });
    fireEvent.click(screen.getByTestId('start-over-button'));

    expect(store.get(fromLoadRecordsState.inputZipFileDataState)).toBeNull();
    expect(store.get(fromLoadRecordsState.inputZipFilenameState)).toBeNull();
  });
});
