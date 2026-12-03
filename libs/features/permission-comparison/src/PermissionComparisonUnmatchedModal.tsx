import { css } from '@emotion/react';
import { formatNumber } from '@jetstream/shared/ui-utils';
import { multiWordObjectFilter } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { Grid, GridCol, Modal, SearchInput } from '@jetstream/ui';
import { FunctionComponent, useMemo, useState } from 'react';
import type { UnmatchedPermissionSet } from './utils/permission-comparison-types';

export interface PermissionComparisonUnmatchedModalProps {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  sourceOnly: UnmatchedPermissionSet[];
  targetOnly: UnmatchedPermissionSet[];
  onClose: () => void;
}

const UnmatchedList: FunctionComponent<{ heading: string; items: UnmatchedPermissionSet[]; totalCount: number }> = ({
  heading,
  items,
  totalCount,
}) => (
  <div>
    <h3 className="slds-text-heading_small slds-m-bottom_x-small">
      {heading} ({items.length === totalCount ? formatNumber(totalCount) : `${formatNumber(items.length)} of ${formatNumber(totalCount)}`})
    </h3>
    {!items.length && <p className="slds-text-color_weak">{totalCount ? 'No matches' : 'None'}</p>}
    <ul
      className="slds-has-dividers_bottom-space"
      css={css`
        max-height: 50vh;
        overflow-y: auto;
      `}
    >
      {items.map(({ key, label, name, type }) => (
        <li key={key} className="slds-item">
          <div className="slds-truncate" title={label}>
            {label}
          </div>
          <div className="slds-text-body_small slds-text-color_weak slds-truncate" title={name}>
            {type === 'Profile' ? 'Profile' : `Permission Set • ${name}`}
          </div>
        </li>
      ))}
    </ul>
  </div>
);

/**
 * Lists the profiles and permission sets that exist in only one of the two orgs. They have nothing to be compared
 * against, but knowing they are missing is itself part of aligning two orgs.
 */
export const PermissionComparisonUnmatchedModal: FunctionComponent<PermissionComparisonUnmatchedModalProps> = ({
  sourceOrg,
  targetOrg,
  sourceOnly,
  targetOnly,
  onClose,
}) => {
  const [filterText, setFilterText] = useState('');

  const filteredSourceOnly = useMemo(
    () => (filterText ? sourceOnly.filter(multiWordObjectFilter(['label', 'name'], filterText)) : sourceOnly),
    [sourceOnly, filterText],
  );
  const filteredTargetOnly = useMemo(
    () => (filterText ? targetOnly.filter(multiWordObjectFilter(['label', 'name'], filterText)) : targetOnly),
    [targetOnly, filterText],
  );

  return (
    <Modal
      header="Only in One Org"
      tagline="Profiles are matched by name and permission sets by API name. These have no match in the other org."
      size="md"
      footer={
        <button type="button" className="slds-button slds-button_neutral" onClick={onClose}>
          Close
        </button>
      }
      onClose={onClose}
    >
      <div className="slds-m-bottom_small">
        <SearchInput id="permission-comparison-unmatched-filter" placeholder="Filter by name or API name..." onChange={setFilterText} />
      </div>
      <Grid gutters wrap>
        <GridCol size={12} sizeMedium={6}>
          <UnmatchedList heading={`Only in ${sourceOrg.label}`} items={filteredSourceOnly} totalCount={sourceOnly.length} />
        </GridCol>
        <GridCol size={12} sizeMedium={6}>
          <UnmatchedList heading={`Only in ${targetOrg.label}`} items={filteredTargetOnly} totalCount={targetOnly.length} />
        </GridCol>
      </Grid>
    </Modal>
  );
};
