import { getSortFieldOptions } from '@jetstream/data-migration-engine';
import type { DescribeSObjectResult, ListItem } from '@jetstream/types';
import { ComboboxWithItems, Grid } from '@jetstream/ui';
import { useMemo } from 'react';
import { buildOrderBy, parseOrderBy } from './migration-scope-utils';

const ID_ORDER = 'Id';
/** An order from a recipe that is more than one field, which is kept until another one is selected */
const CUSTOM_ORDER = '$custom';

interface MigrationSortOrderProps {
  describe: DescribeSObjectResult | undefined;
  orderBy: string | undefined;
  onChange: (orderBy: string | undefined) => void;
}

/** Which records a limit picks: the first ones in this order */
export const MigrationSortOrder = ({ describe, orderBy, onChange }: MigrationSortOrderProps) => {
  const options = useMemo(() => (describe ? getSortFieldOptions(describe) : []), [describe]);
  const parsed = parseOrderBy(orderBy);
  const selected = options.find(({ name }) => name.toLowerCase() === parsed?.field.toLowerCase());
  const isIdOrder = !orderBy || (parsed?.field.toLowerCase() === 'id' && !parsed.descending);
  const isDate = selected?.type === 'date' || selected?.type === 'datetime';
  const items: ListItem[] = [
    ...(!selected && !isIdOrder ? [{ id: CUSTOM_ORDER, value: CUSTOM_ORDER, label: orderBy as string }] : []),
    ...options.map(({ name, label }) => ({ id: name, value: name, label })),
    { id: ID_ORDER, value: ID_ORDER, label: 'Record Id' },
  ];

  function selectField(name: string) {
    const option = options.find((item) => item.name === name);
    if (option) {
      onChange(buildOrderBy(option, option.type === 'date' || option.type === 'datetime'));
    } else if (name === ID_ORDER) {
      onChange(undefined);
    }
  }

  return (
    <Grid gutters verticalAlign="end">
      <div className="slds-col" style={{ width: '14rem' }}>
        <ComboboxWithItems
          comboboxProps={{
            label: 'Sort by',
            labelHelp: 'Decides which records are within the limit.',
            itemLength: 7,
            usePortal: true,
          }}
          items={items}
          selectedItemId={selected?.name ?? (isIdOrder ? ID_ORDER : CUSTOM_ORDER)}
          onSelected={(item) => item && selectField(item.id)}
        />
      </div>
      {selected && (
        <div className="slds-col" style={{ width: '11rem' }}>
          <ComboboxWithItems
            comboboxProps={{ label: 'Sort direction', itemLength: 5, usePortal: true }}
            items={[
              { id: 'desc', value: 'desc', label: isDate ? 'Newest first' : 'Descending' },
              { id: 'asc', value: 'asc', label: isDate ? 'Oldest first' : 'Ascending' },
            ]}
            selectedItemId={parsed?.descending ? 'desc' : 'asc'}
            onSelected={(item) => item && onChange(buildOrderBy(selected, item.id === 'desc'))}
          />
        </div>
      )}
    </Grid>
  );
};
