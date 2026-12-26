import { SalesforceOrgUi } from '@jetstream/types';
import { MetadataRow } from '@jetstream/ui-core';
import { render, screen } from '@testing-library/react';
import { PropsWithChildren } from 'react';
import { expect, it, vi } from 'vitest';
import { MassUpdateRecordsObject } from '../MassUpdateRecordsObject';

vi.mock('@jetstream/ui-core', () => ({
  MassUpdateRecordObjectHeading: () => null,
  MassUpdateRecordsObjectRow: ({ children }: PropsWithChildren) => <div>{children}</div>,
}));

const LOADED_METADATA = { name: 'Account' } as MetadataRow['metadata'];

function setup(row: Partial<MetadataRow>) {
  render(
    <MassUpdateRecordsObject
      org={{ uniqueId: 'org1' } as SalesforceOrgUi}
      row={{ sobject: 'Account', loadError: 'No access', configuration: [], ...row } as MetadataRow}
      commonFields={[]}
      onFieldSelected={vi.fn()}
      handleOptionChange={vi.fn()}
      handleRecordLimitChange={vi.fn()}
      onLoadChildFields={vi.fn()}
      validateRowRecords={vi.fn()}
      handleAddField={vi.fn()}
      handleRemoveField={vi.fn()}
    />,
  );
}

it('suggests selecting the object again when its fields never loaded', () => {
  setup({ metadata: undefined });
  expect(screen.getByText(/Unselect and re-select the object to try again\. No access/)).toBeTruthy();
});

it('does not suggest unselecting the object when reloading its fields failed, that would remove the configuration', () => {
  setup({ metadata: LOADED_METADATA });
  expect(screen.getByText(/Refresh the list of objects to try again\. No access/)).toBeTruthy();
  expect(screen.queryByText(/Unselect/)).toBeNull();
});
