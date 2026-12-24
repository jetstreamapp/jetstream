import { Field, SalesforceOrgUi } from '@jetstream/types';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { UiRecordForm } from '../UiRecordForm';

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;
const sobjectFields = [
  { name: 'Name', label: 'Name', type: 'string', updateable: true, createable: true, nillable: true, length: 80 },
  { name: 'Amount', label: 'Amount', type: 'currency', updateable: true, createable: true, nillable: true },
] as Field[];
const picklistValues = {};
const record = { Name: 'Acme', Amount: 5000 };

describe('UiRecordForm', () => {
  it('removes a field from the modified record when its edit is undone', () => {
    const onChange = vi.fn();
    render(
      <UiRecordForm
        org={org}
        action="edit"
        sobjectFields={sobjectFields}
        picklistValues={picklistValues}
        record={record}
        onChange={onChange}
      />,
    );

    const amount = screen.getByLabelText('Amount (Amount)');
    fireEvent.change(amount, { target: { value: '6000' } });
    fireEvent.blur(amount);
    expect(onChange).toHaveBeenLastCalledWith({ Amount: '6000' });

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));

    expect(Object.keys(onChange.mock.lastCall?.[0])).toEqual([]);
  });
});
