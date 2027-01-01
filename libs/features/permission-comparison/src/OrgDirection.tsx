import { css } from '@emotion/react';
import type { SalesforceOrgUi } from '@jetstream/types';
import { Icon } from '@jetstream/ui';
import { OrgLabelBadge } from '@jetstream/ui-core';
import { FunctionComponent } from 'react';

export interface OrgDirectionProps {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  /** Spoken between the two orgs, where the arrow is shown */
  description: string;
}

/** Source org → target org, centered for use in a modal header */
export const OrgDirection: FunctionComponent<OrgDirectionProps> = ({ sourceOrg, targetOrg, description }) => (
  <div
    css={css`
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: center;
      gap: 0.25rem 0.5rem;
      max-width: 100%;
    `}
  >
    <OrgLabelBadge org={sourceOrg} className="slds-m-horizontal_none" />
    <Icon
      type="utility"
      icon="forward"
      className="slds-icon slds-icon-text-default slds-icon_xx-small"
      omitContainer
      description={description}
    />
    <OrgLabelBadge org={targetOrg} className="slds-m-horizontal_none" />
  </div>
);
