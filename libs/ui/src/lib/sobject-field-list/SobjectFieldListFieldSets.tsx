import { FieldSetType } from '@jetstream/types';
import { FunctionComponent } from 'react';
import Checkbox from '../form/checkbox/Checkbox';
import Grid from '../grid/Grid';

const FIELD_SET_OPTIONS: { type: FieldSetType; label: string; title: string }[] = [
  { type: 'STANDARD', label: 'All standard', title: 'Select every standard field with FIELDS(STANDARD)' },
  {
    type: 'CUSTOM',
    label: 'All custom',
    title: 'Select every custom field with FIELDS(CUSTOM). Salesforce requires a LIMIT of 200 or less.',
  },
  { type: 'ALL', label: 'All fields', title: 'Select every field with FIELDS(ALL). Salesforce requires a LIMIT of 200 or less.' },
];

export interface SobjectFieldListFieldSetsProps {
  idPrefix: string;
  fieldSets: FieldSetType[];
  onChange: (fieldSets: FieldSetType[]) => void;
}

/**
 * Toggles for the SOQL `FIELDS()` selections, which select a whole group of fields on the server instead
 * of listing each one. Salesforce allows one `FIELDS()` per query, so checking standard and custom together selects all.
 */
export const SobjectFieldListFieldSets: FunctionComponent<SobjectFieldListFieldSetsProps> = ({ idPrefix, fieldSets, onChange }) => {
  function handleChange(type: FieldSetType, checked: boolean) {
    if (!checked) {
      onChange(fieldSets.filter((fieldSet) => fieldSet !== type));
    } else if (type === 'ALL') {
      onChange(['ALL']);
    } else {
      // Only one FIELDS() is allowed per query, so standard + custom becomes all
      const otherSet = type === 'STANDARD' ? 'CUSTOM' : 'STANDARD';
      onChange(fieldSets.includes(otherSet) ? ['ALL'] : [type]);
    }
  }

  const requiresLimit = fieldSets.includes('ALL') || fieldSets.includes('CUSTOM');

  return (
    <div className="slds-p-horizontal_xx-small slds-p-bottom_xx-small" data-testid="field-sets">
      <Grid wrap verticalAlign="center">
        <span className="slds-text-body_small slds-text-color_weak slds-m-right_x-small">Field sets</span>
        {FIELD_SET_OPTIONS.map(({ type, label, title }) => (
          <div key={type} className="slds-m-right_small">
            <Checkbox
              id={`${idPrefix}field-set-${type}`}
              checked={fieldSets.includes(type)}
              label={label}
              inputProps={{ title }}
              onChange={(checked) => handleChange(type, checked)}
            />
          </div>
        ))}
      </Grid>
      {requiresLimit && (
        <p className="slds-text-body_small slds-text-color_weak slds-m-top_xx-small">
          FIELDS(ALL) and FIELDS(CUSTOM) require a limit of 200 or less. Fields covered by a selected set are not listed separately.
        </p>
      )}
    </div>
  );
};

export default SobjectFieldListFieldSets;
