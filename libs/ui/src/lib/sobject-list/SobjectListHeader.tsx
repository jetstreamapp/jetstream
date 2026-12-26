import { Maybe } from '@jetstream/types';
import { formatDistanceToNow } from 'date-fns/formatDistanceToNow';
import { formatRelative } from 'date-fns/formatRelative';
import { Fragment, FunctionComponent, useEffect, useReducer } from 'react';
import Grid from '../grid/Grid';
import Icon from '../widgets/Icon';
import Tooltip from '../widgets/Tooltip';
import { ObjectFilterValues, SobjectFieldListFilter } from './SobjectListFilter';

const AGE_REFRESH_INTERVAL = 60_000;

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
  // The age is relative to the current time, so it is out of date if nothing else renders the header
  const [, refreshAge] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    const interval = setInterval(refreshAge, AGE_REFRESH_INTERVAL);
    return () => clearInterval(interval);
  }, []);

  return (
    <Fragment>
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
              <Icon type="utility" icon="refresh" description="Reload objects" className="slds-button__icon" omitContainer />
            </button>
          </Tooltip>
        </div>
      </Grid>
      {/* Always takes up space, the height of the list below is only measured once */}
      <p className="slds-text-body_small slds-text-color_weak slds-text-align_center">
        {/* Always rendered, a status is only announced if its content changes. The age is left out since it changes every minute */}
        <span role="status">{isReloading ? 'Updating…' : ''}</span>
        {!isReloading && (updatedAt ? `Updated ${formatDistanceToNow(updatedAt, { addSuffix: true })}` : '\u00A0')}
      </p>
    </Fragment>
  );
};
