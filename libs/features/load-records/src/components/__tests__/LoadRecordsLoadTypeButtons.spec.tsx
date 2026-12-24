import { FieldWithRelatedEntities } from '@jetstream/types';
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LoadRecordsLoadTypeButtons, LoadRecordsLoadTypeButtonsProps } from '../LoadRecordsLoadTypeButtons';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
}));

const accountFields = [
  { name: 'Id', label: 'Id' },
  { name: 'Account_Key__c', label: 'Account Key' },
] as FieldWithRelatedEntities[];
const contactFields = [
  { name: 'Id', label: 'Id' },
  { name: 'Contact_Key__c', label: 'Contact Key' },
] as FieldWithRelatedEntities[];

function renderButtons(overrides: Partial<LoadRecordsLoadTypeButtonsProps> = {}) {
  const props: LoadRecordsLoadTypeButtonsProps = {
    selectedType: 'UPSERT',
    loadingFields: false,
    externalIdFields: accountFields,
    externalId: 'Account_Key__c',
    isCustomMetadataObject: false,
    onChange: vi.fn(),
    ...overrides,
  };
  const { rerender } = render(<LoadRecordsLoadTypeButtons {...props} />);
  return {
    props,
    update: (changes: Partial<LoadRecordsLoadTypeButtonsProps>) => rerender(<LoadRecordsLoadTypeButtons {...props} {...changes} />),
  };
}

describe('LoadRecordsLoadTypeButtons', () => {
  it('clears the external Id of the load when the new object does not have that field', () => {
    const { props, update } = renderButtons();
    expect(props.onChange).not.toHaveBeenCalled();

    update({ externalIdFields: contactFields });
    expect(props.onChange).toHaveBeenCalledWith('UPSERT', null);
  });

  it('keeps the external Id while fields are loading and when the new object also has it', () => {
    const { props, update } = renderButtons({ externalId: 'Id' });

    update({ loadingFields: true, externalIdFields: [] });
    update({ externalIdFields: contactFields });
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it('keeps the fixed external Id used by custom metadata', () => {
    const { props } = renderButtons({ externalId: 'DeveloperName', isCustomMetadataObject: true });
    expect(props.onChange).not.toHaveBeenCalled();
  });
});
