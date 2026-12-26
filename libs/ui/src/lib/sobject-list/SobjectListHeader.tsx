import { Maybe } from '@jetstream/types';
import classNames from 'classnames';
import { formatRelative } from 'date-fns/formatRelative';
import { FunctionComponent } from 'react';
import Grid from '../grid/Grid';
import Icon from '../widgets/Icon';
import Tooltip from '../widgets/Tooltip';
import { ObjectFilterValues, SobjectFieldListFilter } from './SobjectListFilter';

export interface SobjectListHeaderProps {
  label: string;
  /** When the objects were retrieved from Salesforce */
  updatedAt: Maybe<number>;
  /** The objects that are shown are being replaced */
  isReloading: boolean;
  refreshDisabled: boolean;
  onFiltersChange: (filters: ObjectFilterValues) => void;
  onRefresh: () => void;
}

export const SobjectListHeader: FunctionComponent<SobjectListHeaderProps> = ({
  label,
  updatedAt,
  isReloading,
  refreshDisabled,
  onFiltersChange,
  onRefresh,
}) => {
  return (
    <Grid>
      <h2 className="slds-text-heading_medium slds-grow slds-text-align_center">
        {label}
        <SobjectFieldListFilter onChange={onFiltersChange} />
      </h2>
      <div>
        <Tooltip
          id="sobject-list-refresh-tooltip"
          content={updatedAt ? `Last updated from Salesforce ${formatRelative(updatedAt, new Date())}` : ''}
        >
          <button
            data-testid="sobject-list-refresh"
            className="slds-button slds-button_icon slds-button_icon-container"
            disabled={refreshDisabled}
            onClick={onRefresh}
          >
            <Icon
              type="utility"
              icon="refresh"
              description="Reload objects"
              className={classNames('slds-button__icon', { spin: isReloading })}
              omitContainer
            />
          </button>
        </Tooltip>
        {/* Always rendered, a status is only announced if its content changes */}
        <span role="status" className="slds-assistive-text">
          {isReloading ? 'Updating…' : ''}
        </span>
      </div>
    </Grid>
  );
};
