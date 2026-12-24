import { SalesforceOrgUi } from '@jetstream/types';
import { fromQueryState, useQueryRestore } from '@jetstream/ui-core';
import { act, render } from '@testing-library/react';
import { createStore, Provider, useAtomValue } from 'jotai';
import { useEffect } from 'react';
import QueryBuilderSoqlUpdater from '../../QueryBuilder/QueryBuilderSoqlUpdater';
import QueryBuilderAdvancedOptions from '../QueryBuilderAdvancedOptions';

function AdvancedOptions() {
  const selectedFields = useAtomValue(fromQueryState.selectedQueryFieldsState);
  const filterFields = useAtomValue(fromQueryState.filterQueryFieldsState);
  return (
    <QueryBuilderAdvancedOptions
      org={{} as SalesforceOrgUi}
      sobject="Opportunity"
      selectedFields={selectedFields}
      filterFields={filterFields}
      initialOpenIds={['fieldFunctions', 'groupBy', 'having']}
      onLoadRelatedFields={async () => []}
    />
  );
}

/** Mounts the parts of the query builder that turn a query into state and the state back into a query */
export function renderQueryRestore() {
  const store = createStore();
  const result: { restore: (soql?: string, isTooling?: boolean) => Promise<void>; hasWarning: boolean } = {
    restore: async () => undefined,
    hasWarning: false,
  };

  function Restore() {
    const [restore] = useQueryRestore('', false, {
      silent: true,
      endRestore: (fatalError, _isTooling, errors) => {
        if (fatalError || !errors) {
          throw new Error('The query was not restored');
        }
        // These are the conditions for the "Some parts of your query could not be restored" message
        result.hasWarning =
          errors.missingFields.length > 0 ||
          errors.missingMisc.length > 0 ||
          Object.values(errors.missingSubqueryFields).some((fields) => fields.length > 0);
      },
    });
    useEffect(() => {
      result.restore = restore;
    }, [restore]);
    return null;
  }

  render(
    <Provider store={store}>
      <Restore />
      <QueryBuilderSoqlUpdater />
      <AdvancedOptions />
    </Provider>,
  );

  return {
    store,
    getSoql: () => store.get(fromQueryState.querySoqlState).replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')'),
    restoreSoql: async (soql: string) => {
      result.hasWarning = false;
      await act(async () => {
        await result.restore(soql);
      });
      return { hasWarning: result.hasWarning };
    },
  };
}
