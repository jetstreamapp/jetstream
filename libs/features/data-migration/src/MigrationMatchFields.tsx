import type { MatchKey } from '@jetstream/data-migration-engine';
import type { ListItem } from '@jetstream/types';
import { ComboboxWithItems, Grid, Icon } from '@jetstream/ui';
import { useState } from 'react';
import { addHistoryKey, describeMatchKeys, describeNotUnique } from './migration-target-action';

const SAME_ID_KEY = '$sameId';
const PREVIOUS_RUN_KEY = '$previousRun';

export interface MatchFieldOption {
  name: string;
  label: string;
  unique: boolean;
}

interface MigrationMatchFieldsProps {
  fieldOptions: MatchFieldOption[];
  matchKeys: MatchKey[];
  /** Records are remembered per pair of orgs, so this finds nothing when it is not known where they came from */
  canMatchPreviousRun: boolean;
  /** Records the chosen key does not find are matched on earlier migrations. A package adds that itself. */
  addsHistory: boolean;
  disabled: boolean;
  onChange: (matchKeys: MatchKey[]) => void;
}

/** What identifies an existing record in the target: one or more fields, the record Id or an earlier migration */
export const MigrationMatchFields = ({
  fieldOptions,
  matchKeys,
  canMatchPreviousRun,
  addsHistory,
  disabled,
  onChange,
}: MigrationMatchFieldsProps) => {
  const [addingField, setAddingField] = useState(false);
  // Only the first match key is edited here. A recipe written by hand may list more, tried when the first finds nothing.
  const [firstKey, ...fallbackKeys] = matchKeys;
  const matchFields = firstKey?.kind === 'fields' ? firstKey.fields : [];
  const isNotUnique = matchFields.length > 0 && !fieldOptions.some(({ name, unique }) => unique && matchFields.includes(name));
  // The fields after the first, plus an empty slot while the user is adding one
  const additionalSlots: (string | null)[] = [...matchFields.slice(1), ...(addingField ? [null] : [])];
  const offeredFields = new Set(fieldOptions.map(({ name }) => name));
  const fieldItems: ListItem[] = [
    ...fieldOptions.map(({ name, label, unique }) => ({
      id: name,
      value: name,
      label: `${label} (${name})`,
      secondaryLabel: unique ? 'Unique' : undefined,
    })),
    // A field that is no longer offered, for example because it is masked, still shows as what is selected
    ...matchFields.filter((name) => !offeredFields.has(name)).map((name) => ({ id: name, value: name, label: name })),
  ];
  const firstItems: ListItem[] = [
    ...(canMatchPreviousRun
      ? [
          {
            id: PREVIOUS_RUN_KEY,
            value: PREVIOUS_RUN_KEY,
            label: 'Previously migrated records',
            secondaryLabel: 'From earlier migrations on this device',
          },
        ]
      : []),
    { id: SAME_ID_KEY, value: SAME_ID_KEY, label: 'Same record Id', secondaryLabel: 'For sandboxes created from the source org' },
    ...fieldItems.filter(({ id }) => !matchFields.slice(1).includes(id)),
  ];
  const selectedItemId =
    firstKey?.kind === 'sameId' ? SAME_ID_KEY : firstKey?.kind === 'previousRun' ? PREVIOUS_RUN_KEY : (matchFields[0] ?? null);

  function setFirstKey(itemId: string) {
    const others = addsHistory && itemId !== PREVIOUS_RUN_KEY ? addHistoryKey(fallbackKeys) : fallbackKeys;
    if (itemId === SAME_ID_KEY || itemId === PREVIOUS_RUN_KEY) {
      const kind = itemId === SAME_ID_KEY ? 'sameId' : 'previousRun';
      setAddingField(false);
      onChange([{ kind }, ...others.filter((matchKey) => matchKey.kind !== kind)]);
      return;
    }
    // Changing the first field keeps the others
    onChange([{ kind: 'fields', fields: [itemId, ...matchFields.slice(1)] }, ...others]);
  }

  /** Sets, replaces or (with null) removes one of the fields after the first. The last slot may be one not chosen yet. */
  function setAdditionalField(index: number, fieldName: string | null) {
    setAddingField(false);
    const additional = matchFields.slice(1);
    if (fieldName) {
      additional[index] = fieldName;
    } else if (index < additional.length) {
      additional.splice(index, 1);
    } else {
      return;
    }
    onChange([{ kind: 'fields', fields: [matchFields[0], ...additional] }, ...fallbackKeys]);
  }

  return (
    <>
      <ComboboxWithItems
        comboboxProps={{
          label: 'Match on',
          labelHelp:
            'Records match when all of these fields have the same value. Add more fields if one is not unique, for example last name and email.',
          placeholder: 'Select a field',
          itemLength: 7,
          disabled,
          isRequired: true,
          hasError: !firstKey,
          usePortal: true,
        }}
        items={firstItems}
        selectedItemId={selectedItemId}
        onSelected={(item) => item && setFirstKey(item.id)}
      />
      {/* Further fields stack under the first without a label of their own */}
      {additionalSlots.map((fieldName, i) => (
        <Grid key={fieldName ?? 'new'} verticalAlign="center" className="slds-m-top_xx-small">
          <div className="slds-grow">
            <ComboboxWithItems
              comboboxProps={{
                label: `Match field ${i + 2}`,
                hideLabel: true,
                placeholder: 'Select a field',
                itemLength: 7,
                disabled,
                usePortal: true,
              }}
              items={fieldItems.filter(({ id }) => id === fieldName || !matchFields.includes(id))}
              selectedItemId={fieldName}
              onSelected={(item) => item && setAdditionalField(i, item.id)}
            />
          </div>
          <button
            className="slds-button slds-button_icon slds-button_icon-border slds-m-left_xx-small"
            title="Remove this field"
            disabled={disabled}
            onClick={() => setAdditionalField(i, null)}
          >
            <Icon type="utility" icon="delete" className="slds-button__icon" omitContainer />
            <span className="slds-assistive-text">Remove match field {i + 2}</span>
          </button>
        </Grid>
      ))}
      {firstKey?.kind === 'fields' && !addingField && (
        <button className="slds-button slds-m-top_xx-small" disabled={disabled} onClick={() => setAddingField(true)}>
          <Icon type="utility" icon="add" className="slds-button__icon slds-button__icon_left" omitContainer />
          Add field
        </button>
      )}
      {isNotUnique && <p className="slds-text-color_weak">{describeNotUnique(matchFields)}</p>}
      {fallbackKeys.length > 0 && (
        <p className="slds-text-color_weak">
          If there is no match, also match on {describeMatchKeys(fallbackKeys)}.{' '}
          <button className="slds-button" disabled={disabled} onClick={() => onChange([firstKey])}>
            Remove
          </button>
        </p>
      )}
    </>
  );
};
