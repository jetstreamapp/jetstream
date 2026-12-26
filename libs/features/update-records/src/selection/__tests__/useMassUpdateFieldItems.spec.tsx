import * as clientData from '@jetstream/shared/data';
import { getFlattenedListItemsById } from '@jetstream/shared/ui-utils';
import { ListItem, SalesforceOrgUi } from '@jetstream/types';
import { DEFAULT_FIELD_CONFIGURATION, MetadataRow, TransformationOptions } from '@jetstream/ui-core';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { PropsWithChildren } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isConfigured } from '../../mass-update-records.state';
import { useMassUpdateFieldItems } from '../useMassUpdateFieldItems';

vi.mock('@jetstream/shared/data');

const org = { uniqueId: 'org1' } as SalesforceOrgUi;
const otherOrg = { uniqueId: 'org2' } as SalesforceOrgUi;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((_resolve, _reject) => {
    resolve = _resolve;
    reject = _reject;
  });
  return { promise, resolve, reject };
}

const field = (name: string, overrides = {}) => ({ name, label: name, type: 'string', updateable: true, ...overrides });

function setup(initialSelected: string[]) {
  const store = createStore();
  const wrapper = ({ children }: PropsWithChildren) => <Provider store={store}>{children}</Provider>;
  const hook = renderHook(({ selected, selectedOrg = org }) => useMassUpdateFieldItems(selectedOrg, selected), {
    wrapper,
    initialProps: { selected: initialSelected } as { selected: string[]; selectedOrg?: SalesforceOrgUi },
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

    it.each([
      {
        outcome: 'fields',
        respond: (request: ReturnType<typeof deferred<any>>) => request.resolve({ data: { fields: [field('Org1__c')] } }),
      },
      { outcome: 'error', respond: (request: ReturnType<typeof deferred<any>>) => request.reject(new Error('Expired session')) },
    ])('should ignore the $outcome of the prior org when the same object is selected in another org', async ({ respond }) => {
      const priorOrgDescribe = deferred<any>();
      vi.mocked(clientData.describeSObject).mockImplementation(async ({ uniqueId }) =>
        uniqueId === org.uniqueId ? priorOrgDescribe.promise : ({ data: { fields: [field('Org2__c')] } } as any),
      );
      const { rerender, getRow } = setup(['Account', 'Contact']);

      rerender({ selected: [], selectedOrg: otherOrg });
      rerender({ selected: ['Account', 'Contact'], selectedOrg: otherOrg });
      await waitFor(() => expect(getRow('Contact')?.loading).toBe(false));
      await act(async () => respond(priorOrgDescribe));

      expect(getRow('Account')?.fields.map(({ id }) => id)).toEqual(['Org2__c']);
      expect(getRow('Account')?.loadError).toBeUndefined();
      // The rest of the objects are not requested from the prior org anymore
      expect(clientData.describeSObject).not.toHaveBeenCalledWith(org, 'Contact');
    });
  });

  describe('reloading metadata', () => {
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

    it('should ignore related fields of the prior org when the same object is selected in another org', async () => {
      mockDescribes({ Account: [lookup] });
      const { result, rerender, getRow } = setup(['Account']);
      await waitFor(() => expect(getRow('Account')?.loading).toBe(false));
      const priorOrgDescribe = deferred<any>();
      vi.mocked(clientData.describeSObject).mockReturnValueOnce(priorOrgDescribe.promise);
      act(() => {
        result.current.onLoadChildFields('Account', getRow('Account')?.valueFields[0] as ListItem);
      });

      rerender({ selected: [], selectedOrg: otherOrg });
      rerender({ selected: ['Account'], selectedOrg: otherOrg });
      await waitFor(() => expect(getRow('Account')?.loading).toBe(false));
      await act(async () => priorOrgDescribe.resolve({ data: { name: 'User', fields: [field('Org1__c')] } }));

      expect(getRow('Account')?.valueFields[0].id).toBe('Owner');
      expect(getRow('Account')?.valueFields[0].childItems).toBeUndefined();
    });

    it('should ignore the prior org when the same object is selected in another org', async () => {
      mockDescribes({ Account: [field('Org1__c')] });
      const { result, rerender, getRow } = setup(['Account']);
      await waitFor(() => expect(getRow('Account')?.loading).toBe(false));
      const priorOrgDescribe = deferred<any>();
      vi.mocked(clientData.describeSObject).mockReturnValueOnce(priorOrgDescribe.promise);
      act(() => {
        result.current.reloadMetadata();
      });

      mockDescribes({ Account: [field('Org2__c')] });
      rerender({ selected: [], selectedOrg: otherOrg });
      rerender({ selected: ['Account'], selectedOrg: otherOrg });
      await waitFor(() => expect(getRow('Account')?.loading).toBe(false));
      await act(async () => priorOrgDescribe.resolve({ data: { name: 'Account', fields: [field('Org1__c')] } }));

      expect(getRow('Account')?.fields.map(({ id }) => id)).toEqual(['Org2__c']);
    });

    describe('when a value is read from another field', () => {
      const polymorphicLookup = field('OwnerId', { referenceTo: ['Group', 'User'], relationshipName: 'Owner' });

      async function setupAlternateField(
        fieldsBySobject: Parameters<typeof mockDescribes>[0],
        /** Ids of the items the user expanded to get to the field */
        expandedIds: string[],
        source: Pick<TransformationOptions, 'alternateField' | 'alternateFieldTarget'>,
      ) {
        mockDescribes(fieldsBySobject);
        const hook = setup(['Account']);
        await waitFor(() => expect(hook.getRow('Account')?.loading).toBe(false));
        for (const expandedId of expandedIds) {
          const items = Object.values(getFlattenedListItemsById(hook.getRow('Account')?.valueFields ?? []));
          const item = items.find(({ id }) => id === expandedId) as ListItem;
          await act(async () => hook.result.current.onLoadChildFields('Account', item));
        }
        act(() => {
          hook.result.current.onFieldSelected(0, 'Account', 'Fax');
          hook.result.current.handleOptionChange(0, 'Account', {
            ...DEFAULT_FIELD_CONFIGURATION.transformationOptions,
            ...source,
            option: 'anotherField',
          });
        });
        expect(hook.getRow('Account')?.isValid).toBe(true);
        return {
          reload: () => act(async () => hook.result.current.reloadMetadata()),
          getSource: () => {
            const { isValid, configuration } = hook.getRow('Account') as MetadataRow;
            const { alternateField, alternateFieldTarget } = configuration[0].transformationOptions;
            return { isValid, alternateField, alternateFieldTarget };
          },
        };
      }

      const CLEARED = { isValid: false, alternateField: null, alternateFieldTarget: null };
      const USER_EMAIL = { alternateField: 'Owner.Email', alternateFieldTarget: { relationshipName: 'Owner', sobject: 'User' } };
      const ACCOUNT = [field('Fax'), field('Source__c'), lookup];
      const POLYMORPHIC_ACCOUNT = [field('Fax'), polymorphicLookup];

      it('should clear the field when it was deleted', async () => {
        const { reload, getSource } = await setupAlternateField({ Account: ACCOUNT }, [], { alternateField: 'Source__c' });
        mockDescribes({ Account: [field('Fax'), lookup] });
        await reload();
        expect(getSource()).toEqual(CLEARED);
      });

      it.each([
        { reason: 'the related field was deleted', account: ACCOUNT, user: [field('Name')] },
        { reason: 'the lookup was deleted', account: [field('Fax')], user: [field('Email')] },
      ])('should clear a related field when $reason', async ({ account, user }) => {
        const { reload, getSource } = await setupAlternateField({ Account: ACCOUNT, User: [field('Email')] }, ['Owner'], {
          alternateField: 'Owner.Email',
        });
        mockDescribes({ Account: account, User: user });
        await reload();
        expect(getSource()).toEqual(CLEARED);
      });

      it('should keep a related field when the related object could not be reloaded', async () => {
        const { reload, getSource } = await setupAlternateField({ Account: ACCOUNT, User: [field('Email')] }, ['Owner'], {
          alternateField: 'Owner.Email',
        });
        vi.mocked(clientData.describeSObject).mockImplementation(async (_org, sobject) => {
          if (sobject === 'User') {
            throw new Error('No access');
          }
          return { data: { name: sobject, fields: ACCOUNT } } as any;
        });
        await reload();
        expect(getSource()).toEqual({ isValid: true, alternateField: 'Owner.Email', alternateFieldTarget: undefined });
      });

      it('should keep a related field when the fields of the related object were never loaded', async () => {
        const { reload, getSource } = await setupAlternateField({ Account: ACCOUNT }, [], { alternateField: 'Owner.Email' });
        await reload();
        expect(getSource()).toMatchObject({ isValid: true, alternateField: 'Owner.Email' });
      });

      it.each([
        {
          change: 'nothing changed',
          account: POLYMORPHIC_ACCOUNT,
          user: [field('Email')],
          expected: { isValid: true, ...USER_EMAIL },
        },
        {
          // The other object of the lookup still has a field with this name
          change: 'the field was deleted from the chosen object',
          account: POLYMORPHIC_ACCOUNT,
          user: [field('Name')],
          expected: CLEARED,
        },
        {
          change: 'the lookup cannot point to the chosen object anymore',
          account: [field('Fax'), { ...polymorphicLookup, referenceTo: ['Group', 'Queue'] }],
          user: [field('Email')],
          expected: CLEARED,
        },
      ])('should only look at the chosen object of a lookup to several objects when $change', async ({ account, user, expected }) => {
        const { reload, getSource } = await setupAlternateField(
          { Account: POLYMORPHIC_ACCOUNT, User: [field('Email')], Group: [field('Email')] },
          ['Owner', 'Owner::User', 'Owner::Group'],
          USER_EMAIL,
        );
        mockDescribes({ Account: account, User: user, Group: [field('Email')], Queue: [field('Email')] });
        await reload();
        expect(getSource()).toEqual(expected);
      });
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

    describe('when something changes while validating', () => {
      const metadata = { name: 'Account', fields: [field('Fax'), field('Phone')] };

      async function setupPendingValidation() {
        vi.mocked(clientData.describeSObject).mockResolvedValue({ data: metadata } as any);
        const hook = await setupConfiguredRow();
        const queryResults = deferred<any>();
        vi.mocked(clientData.query).mockReturnValueOnce(queryResults.promise);
        act(() => {
          hook.result.current.validateRowRecords('Account');
        });
        expect(hook.getRow('Account')?.loading).toBe(true);
        return { ...hook, finishValidation: () => act(async () => queryResults.resolve({ queryResults: { totalSize: 1 } })) };
      }

      it('should require validation again after the metadata was reloaded', async () => {
        const { result, store, getRow, finishValidation } = await setupPendingValidation();
        await act(async () => result.current.reloadMetadata());
        await finishValidation();

        expect(getRow('Account')?.validationResults).toBeNull();
        expect(getRow('Account')?.loading).toBe(false);
        expect(store.get(isConfigured)).toBe(false);
      });

      it('should require validation again after the configuration changed', async () => {
        const { result, getRow, finishValidation } = await setupPendingValidation();
        act(() => result.current.applyCommonField(0, 'Phone'));
        await finishValidation();

        expect(getRow('Account')?.validationResults).toBeNull();
        expect(getRow('Account')?.loading).toBe(false);
      });

      it('should wait for the newer validation', async () => {
        const { result, getRow, finishValidation } = await setupPendingValidation();
        await act(async () => result.current.reloadMetadata());
        const newerResults = deferred<any>();
        vi.mocked(clientData.query).mockReturnValueOnce(newerResults.promise);
        act(() => {
          result.current.validateRowRecords('Account');
        });
        await finishValidation();
        expect(getRow('Account')?.loading).toBe(true);
        expect(getRow('Account')?.validationResults?.isValid).toBe(false);

        await act(async () => newerResults.resolve({ queryResults: { totalSize: 2 } }));
        expect(getRow('Account')?.validationResults).toEqual({ isValid: true, impactedRecords: 2, error: null });
        expect(getRow('Account')?.loading).toBe(false);
      });

      it('should keep loading the same object in another org', async () => {
        const { rerender, getRow, finishValidation } = await setupPendingValidation();
        const otherOrgDescribe = deferred<any>();
        vi.mocked(clientData.describeSObject).mockReturnValue(otherOrgDescribe.promise);
        rerender({ selected: [], selectedOrg: otherOrg });
        rerender({ selected: ['Account'], selectedOrg: otherOrg });
        await finishValidation();

        expect(getRow('Account')?.loading).toBe(true);
        expect(getRow('Account')?.validationResults).toBeFalsy();
      });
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
