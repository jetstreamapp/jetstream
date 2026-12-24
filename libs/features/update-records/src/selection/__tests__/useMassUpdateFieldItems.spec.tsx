import * as clientData from '@jetstream/shared/data';
import { ListItem, SalesforceOrgUi } from '@jetstream/types';
import { MetadataRow } from '@jetstream/ui-core';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { PropsWithChildren } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isConfigured } from '../../mass-update-records.state';
import { useMassUpdateFieldItems } from '../useMassUpdateFieldItems';

vi.mock('@jetstream/shared/data');

const org = { uniqueId: 'org1' } as SalesforceOrgUi;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((_resolve, _reject) => {
    resolve = _resolve;
    reject = _reject;
  });
  return { promise, resolve, reject };
}

function setup(initialSelected: string[]) {
  const store = createStore();
  const wrapper = ({ children }: PropsWithChildren) => <Provider store={store}>{children}</Provider>;
  const hook = renderHook(({ selected }) => useMassUpdateFieldItems(org, selected), {
    wrapper,
    initialProps: { selected: initialSelected },
  });
  const getRow = (sobject: string): MetadataRow | undefined => hook.result.current.rows.find((row) => row.sobject === sobject);
  return { ...hook, store, getRow };
}

describe('useMassUpdateFieldItems', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(clientData.describeSObject).mockResolvedValue({ data: { fields: [] } } as any);
    vi.mocked(clientData.query).mockResolvedValue({ queryResults: { totalSize: 5 } } as any);
  });

  describe('loading metadata', () => {
    it('should load the remaining objects when another object is deselected', async () => {
      const accountDescribe = deferred<any>();
      vi.mocked(clientData.describeSObject).mockImplementation(async (_org, sobject) =>
        sobject === 'Account' ? accountDescribe.promise : ({ data: { fields: [] } } as any),
      );
      const { rerender, getRow } = setup(['Account', 'Contact', 'Lead']);

      rerender({ selected: ['Account', 'Lead'] });
      await act(async () => accountDescribe.resolve({ data: { fields: [] } }));

      await waitFor(() => expect(getRow('Lead')?.loading).toBe(false));
      expect(getRow('Account')?.loading).toBe(false);
      expect(getRow('Contact')).toBeUndefined();
    });

    it('should stop loading and keep the error when metadata cannot be fetched', async () => {
      vi.mocked(clientData.describeSObject).mockRejectedValue(new Error('No access'));
      const { getRow } = setup(['Account']);

      await waitFor(() => expect(getRow('Account')?.loadError).toBe('No access'));
      expect(getRow('Account')?.loading).toBe(false);
    });

    it('should ignore a metadata error for an object that is no longer selected', async () => {
      const accountDescribe = deferred<any>();
      vi.mocked(clientData.describeSObject).mockReturnValue(accountDescribe.promise);
      const { rerender, result } = setup(['Account']);

      rerender({ selected: [] });
      await act(async () => accountDescribe.reject(new Error('No access')));

      expect(result.current.rows).toEqual([]);
    });
  });

  describe('reloading metadata', () => {
    const field = (name: string, overrides = {}) => ({ name, label: name, type: 'string', updateable: true, ...overrides });

    function mockDescribes(fieldsBySobject: Record<string, ReturnType<typeof field>[]>) {
      vi.mocked(clientData.describeSObject).mockImplementation(
        async (_org, sobject) => ({ data: { name: sobject, fields: fieldsBySobject[sobject] } }) as any,
      );
    }

    const lookup = field('OwnerId', { referenceTo: ['User'], relationshipName: 'Owner' });

    it('should keep the configuration, load new fields and require validation again', async () => {
      mockDescribes({ Account: [field('Fax'), lookup], User: [field('Email')] });
      const { result, getRow } = setup(['Account']);
      await waitFor(() => expect(getRow('Account')?.loading).toBe(false));
      act(() => {
        result.current.onFieldSelected(0, 'Account', 'Fax');
        result.current.applyCommonOption(0, 'staticValue', 'new');
      });
      const ownerItem = getRow('Account')?.valueFields.find(({ id }) => id === 'Owner');
      await act(async () => result.current.onLoadChildFields('Account', ownerItem as ListItem));
      await act(async () => result.current.validateRowRecords('Account'));
      const configuration = getRow('Account')?.configuration;

      mockDescribes({ Account: [field('Fax'), lookup, field('New__c')], User: [field('Email'), field('NewUserField__c')] });
      await act(async () => result.current.reloadMetadata());

      const row = getRow('Account');
      expect(row?.fields.map(({ id }) => id)).toContain('New__c');
      expect(row?.valueFields.find(({ id }) => id === 'Owner')?.childItems?.map(({ id }) => id)).toEqual([
        'Owner.Email',
        'Owner.NewUserField__c',
      ]);
      expect(row?.configuration).toEqual(configuration);
      expect(row?.isValid).toBe(true);
      expect(row?.validationResults).toBeNull();
    });

    it('should clear a selected field that no longer exists', async () => {
      mockDescribes({ Account: [field('Fax')] });
      const { result, getRow } = setup(['Account']);
      await waitFor(() => expect(getRow('Account')?.loading).toBe(false));
      act(() => {
        result.current.onFieldSelected(0, 'Account', 'Fax');
        result.current.applyCommonOption(0, 'staticValue', 'new');
      });
      expect(getRow('Account')?.isValid).toBe(true);

      mockDescribes({ Account: [field('Phone')] });
      await act(async () => result.current.reloadMetadata());

      expect(getRow('Account')?.configuration[0].selectedField).toBeNull();
      expect(getRow('Account')?.isValid).toBe(false);
    });

    it('should keep the fields when they cannot be reloaded', async () => {
      mockDescribes({ Account: [field('Fax')] });
      const { result, getRow } = setup(['Account']);
      await waitFor(() => expect(getRow('Account')?.loading).toBe(false));

      vi.mocked(clientData.describeSObject).mockRejectedValue(new Error('No access'));
      await act(async () => result.current.reloadMetadata());

      expect(getRow('Account')?.fields.map(({ id }) => id)).toEqual(['Fax']);
      expect(getRow('Account')?.loadError).toBe('No access');
    });
  });

  describe('validation', () => {
    async function setupConfiguredRow() {
      const hook = setup(['Account']);
      await waitFor(() => expect(hook.getRow('Account')?.loading).toBe(false));
      act(() => {
        hook.result.current.onFieldSelected(0, 'Account', 'Fax');
        hook.result.current.handleOptionChange(0, 'Account', {
          option: 'null',
          staticValue: '',
          criteria: 'onlyIfNotBlank',
          whereClause: '',
        });
      });
      return hook;
    }

    it('should ignore the result when the object was deselected while validating', async () => {
      const queryResults = deferred<any>();
      vi.mocked(clientData.query).mockReturnValue(queryResults.promise);
      const { rerender, result } = await setupConfiguredRow();
      act(() => {
        result.current.validateRowRecords('Account');
      });

      rerender({ selected: [] });
      await act(async () => queryResults.resolve({ queryResults: { totalSize: 5 } }));

      expect(result.current.rows).toEqual([]);
    });

    it.each<[string, (hook: ReturnType<typeof useMassUpdateFieldItems>) => void]>([
      ['the field changes', (hook) => hook.onFieldSelected(0, 'Account', 'Phone')],
      ['the common field changes', (hook) => hook.applyCommonField(0, 'Phone')],
      ['the common option changes', (hook) => hook.applyCommonOption(0, 'staticValue', 'new')],
      [
        'a field is removed',
        (hook) => {
          hook.handleAddField('Account');
          hook.handleRemoveField('Account', 1);
        },
      ],
    ])('should require validation again when %s', async (_, makeChange) => {
      const { result, store, getRow } = await setupConfiguredRow();
      await act(async () => result.current.validateRowRecords('Account'));
      expect(getRow('Account')?.validationResults?.impactedRecords).toBe(5);
      expect(store.get(isConfigured)).toBe(true);

      act(() => makeChange(result.current));

      expect(getRow('Account')?.isValid).toBe(true);
      expect(getRow('Account')?.validationResults).toBeNull();
      expect(store.get(isConfigured)).toBe(false);
    });
  });
});
