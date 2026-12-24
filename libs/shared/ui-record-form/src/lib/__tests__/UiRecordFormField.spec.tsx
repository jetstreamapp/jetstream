import { Field, SalesforceOrgUi } from '@jetstream/types';
import { fireEvent, render, screen } from '@testing-library/react';
import { formatISO } from 'date-fns/formatISO';
import { describe, expect, it, vi } from 'vitest';
import { convertMetadataToEditableFields } from '../ui-record-form-utils';
import { UiRecordFormField, UiRecordFormFieldProps } from '../UiRecordFormField';

function setup(metadata: Partial<Field>, props: Partial<UiRecordFormFieldProps>, picklistValues = {}) {
  const [field] = convertMetadataToEditableFields(
    [{ name: 'Field__c', label: 'Field', updateable: true, createable: true, nillable: true, ...metadata } as Field],
    picklistValues,
    'edit',
    { Field__c: props.initialValue },
  );
  const onChange = vi.fn();
  render(
    <UiRecordFormField
      org={{ uniqueId: 'org-1' } as SalesforceOrgUi}
      field={field}
      initialValue={null}
      modifiedValue={undefined as unknown as null}
      showFieldTypes={false}
      onChange={onChange}
      {...props}
    />,
  );
  return { onChange };
}

const getDateInput = () => screen.getByRole<HTMLInputElement>('textbox');

describe('UiRecordFormField', () => {
  it('shows a cleared date as empty when the field is mounted again', () => {
    setup({ type: 'date' }, { initialValue: '2024-05-10', modifiedValue: null });

    expect(getDateInput().value).toBe('');
  });

  it('shows the original date when the field was not modified', () => {
    setup({ type: 'date' }, { initialValue: '2024-05-10' });

    expect(getDateInput().value).toBe('2024-05-10');
  });

  it('goes back to the original date on undo after being mounted with a modified date', () => {
    const { onChange } = setup({ type: 'date' }, { initialValue: '2024-05-10', modifiedValue: formatISO(new Date(2024, 5, 20)) });
    expect(getDateInput().value).toBe('2024-06-20');

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));

    expect(getDateInput().value).toBe('2024-05-10');
    expect(onChange).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), false);
  });

  it.each([
    { initialValue: null, modifiedValue: 'A;B', isModified: true },
    { initialValue: 'A;B', modifiedValue: 'A;B', isModified: false },
  ])('offers undo for a multi-select picklist only when it was mounted with a modified value (%o)', ({ isModified, ...props }) => {
    const picklistValues = { Field__c: { values: ['A', 'B'].map((value) => ({ value, label: value })) } };
    setup({ type: 'multipicklist' }, props, picklistValues);

    expect(!!screen.queryByRole('button', { name: 'Undo' })).toBe(isModified);
  });

  it('shows the current value of a combobox field and treats selecting it again as unmodified', () => {
    const picklistValues = { Field__c: { values: ['Call', 'Email'].map((value) => ({ value, label: value })) } };
    const { onChange } = setup({ type: 'combobox' }, { initialValue: 'Call' }, picklistValues);
    const input = screen.getByRole<HTMLInputElement>('combobox');
    expect(input.value).toBe('Call');

    fireEvent.click(input);
    fireEvent.click(screen.getByRole('option', { name: 'Email' }));
    expect(onChange).toHaveBeenLastCalledWith(expect.anything(), 'Email', true);

    fireEvent.click(input);
    fireEvent.click(screen.getByRole('option', { name: 'Call' }));
    expect(onChange).toHaveBeenLastCalledWith(expect.anything(), 'Call', false);
  });
});
