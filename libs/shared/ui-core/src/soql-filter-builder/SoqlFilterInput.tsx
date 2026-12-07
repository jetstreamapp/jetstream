import type { SalesforceOrgUi } from '@jetstream/types';
import { Grid, HelpText, Icon } from '@jetstream/ui';
import { useState } from 'react';
import { isValidWhereClause, normalizeWhereClause } from '../mass-update-records/mass-update-records.utils';
import { SoqlFilterBuilderModal } from './SoqlFilterBuilderModal';

export interface SoqlFilterInputProps {
  id: string;
  label: string;
  /** Shown in a tooltip next to the label */
  labelHelp?: string;
  org: SalesforceOrgUi;
  /** The object the condition filters. The builder button is disabled until one is chosen. */
  sobject?: string | null;
  /** The condition, without the WHERE keyword */
  value: string;
  placeholder?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}

/** A SOQL condition that can be typed or built visually: a text input with a button that opens the filter builder */
export const SoqlFilterInput = ({ id, label, labelHelp, org, sobject, value, placeholder, disabled, onChange }: SoqlFilterInputProps) => {
  const [builderOpen, setBuilderOpen] = useState(false);
  // Checked when the user leaves the field, so a half-typed condition is not flagged while they type
  // The value that failed the check is kept, so the error goes away as soon as the value or the object changes
  const [invalidValue, setInvalidValue] = useState<{ value: string; sobject?: string | null } | null>(null);
  const invalid = !!invalidValue && invalidValue.value === value && invalidValue.sobject === sobject;
  const errorId = `${id}-error`;

  function handleBlur() {
    // A pasted condition often still has its WHERE keyword
    const normalized = normalizeWhereClause(value);
    if (normalized !== value) {
      onChange(normalized);
    }
    setInvalidValue(normalized && !isValidWhereClause(normalized) ? { value: normalized, sobject } : null);
  }

  function handleChange(nextValue: string) {
    setInvalidValue(null);
    onChange(nextValue);
  }

  return (
    <div className={invalid ? 'slds-form-element slds-has-error' : 'slds-form-element'}>
      <label className="slds-form-element__label" htmlFor={id}>
        {label}
      </label>
      {labelHelp && <HelpText id={`${id}-label-help-text`} content={labelHelp} />}
      <Grid verticalAlign="center">
        <div className="slds-form-element__control slds-input-has-icon slds-input-has-icon_right slds-grow">
          <input
            id={id}
            className="slds-input"
            placeholder={placeholder}
            disabled={disabled}
            value={value}
            aria-invalid={invalid}
            aria-describedby={
              [labelHelp ? `${id}-label-help-text` : undefined, invalid ? errorId : undefined].filter(Boolean).join(' ') || undefined
            }
            onChange={(event) => handleChange(event.target.value)}
            onBlur={handleBlur}
          />
          {value && !disabled && (
            <button
              type="button"
              className="slds-button slds-button_icon slds-input__icon slds-input__icon_right"
              title="Clear filter"
              onClick={() => handleChange('')}
            >
              <Icon type="utility" icon="clear" className="slds-button__icon" omitContainer />
              <span className="slds-assistive-text">Clear filter</span>
            </button>
          )}
        </div>
        <button
          type="button"
          className="slds-button slds-button_neutral slds-m-left_xx-small slds-no-flex"
          disabled={disabled || !sobject}
          title="Build the filter by choosing fields, operators and values"
          onClick={() => setBuilderOpen(true)}
        >
          <Icon type="utility" icon="filterList" className="slds-button__icon slds-button__icon_left" omitContainer />
          Build
        </button>
      </Grid>
      {invalid && (
        <div id={errorId} className="slds-form-element__help" role="alert">
          This is not a valid SOQL condition. Check it for typos, or use Build to create it.
        </div>
      )}
      {builderOpen && sobject && (
        <SoqlFilterBuilderModal
          org={org}
          sobject={sobject}
          initialWhereClause={value}
          header={`Build a filter for ${sobject}`}
          onApply={handleChange}
          onClose={() => setBuilderOpen(false)}
        />
      )}
    </div>
  );
};
