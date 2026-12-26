import { css } from '@emotion/react';
import { multiWordObjectFilter, NOOP, orderValues } from '@jetstream/shared/utils';
import { ListItem as ListItemType, Maybe, SelectionSetItem, UpDown } from '@jetstream/types';
import classNames from 'classnames';
import uniqueId from 'lodash/uniqueId';
import { createRef, Fragment, FunctionComponent, ReactNode, useEffect, useState } from 'react';
import Checkbox from '../form/checkbox/Checkbox';
import SearchInput from '../form/search-input/SearchInput';
import Grid from '../grid/Grid';
import EmptyState from '../illustrations/EmptyState';
import { FishIllustration } from '../illustrations/FishIllustration';
import AutoFullHeightContainer, { AutoFullHeightContainerProps } from '../layout/AutoFullHeightContainer';
import { SelectionSetConfig, SelectionSetsPopover } from '../selection-sets/SelectionSetsPopover';
import Icon from '../widgets/Icon';
import ItemSelectionSummary from '../widgets/ItemSelectionSummary';
import ShowingCountStatus from '../widgets/ShowingCountStatus';
import Spinner from '../widgets/Spinner';
import Tooltip from '../widgets/Tooltip';
import List from './List';

export interface ListWithFilterMultiSelectProps {
  labels: {
    listHeading?: string;
    filter: string; // {Filter Items}
    descriptorSingular: string; // item -> showing x of x {items} || x {items} selected
    descriptorPlural: string; // items
  };
  items: Maybe<ListItemType[]>;
  selectedItems: string[];
  allowSelectAll?: boolean;
  disabled?: boolean;
  loading?: boolean;
  /** The items that are shown are being replaced, they stay usable in the meantime. Use `loading` if there are none yet. */
  isReloading?: boolean;
  hasError?: boolean;
  allowRefresh?: boolean;
  lastRefreshed?: Maybe<string>;
  autoFillContainerProps?: AutoFullHeightContainerProps;
  /**
   * Optional renderer for a trailing action (e.g. a popover trigger) on each row.
   * Clicks inside the rendered node are prevented from bubbling up, so row selection is unaffected.
   */
  itemTrailingRenderer?: (item: ListItemType) => ReactNode;
  /** Optional control rendered between the filter's result count and the select-all checkbox. */
  headerContent?: ReactNode;
  /** Adds the saved selections button to the "N items selected" row */
  selectionSets?: SelectionSetConfig<ListItemType>;
  onSelected: (items: string[]) => void;
  errorReattempt?: () => void;
  onRefresh?: () => void;
}

const getListItemId = ({ id }: ListItemType) => id;
const getListItemPortableItem = ({ id, label }: ListItemType): SelectionSetItem => ({ key: id, label });

/**
 * Full list implementation with a filter and multi-selection
 * This will extend to the full page height
 */
export const ListWithFilterMultiSelect: FunctionComponent<ListWithFilterMultiSelectProps> = ({
  labels,
  items,
  selectedItems = [],
  allowSelectAll = true,
  disabled = false,
  loading = false,
  isReloading = false,
  hasError,
  allowRefresh,
  lastRefreshed,
  autoFillContainerProps,
  itemTrailingRenderer,
  headerContent,
  selectionSets,
  onSelected,
  errorReattempt,
  onRefresh = NOOP,
}) => {
  const [selectedItemsSet, setSelectedItemsSet] = useState<Set<string>>(new Set<string>(selectedItems || []));
  const [searchTerm, setSearchTerm] = useState('');
  const [id] = useState(() => uniqueId(`select-all-${labels.descriptorSingular}-multi`));
  const [filteredItems, setFilteredItems] = useState<Maybe<ListItemType[]>>(() => {
    if (items && items.length > 0 && searchTerm) {
      return items.filter(multiWordObjectFilter(['label', 'secondaryLabel'], searchTerm));
    }
    return items;
  });
  const [searchInputId] = useState(() => `${labels.descriptorSingular}-filter-${Date.now()}`);
  const ulRef = createRef<HTMLUListElement>();

  useEffect(() => {
    if (items && items.length > 0 && searchTerm) {
      setFilteredItems(items.filter(multiWordObjectFilter(['label', 'secondaryLabel'], searchTerm)));
    } else {
      setFilteredItems(items);
    }
  }, [items, searchTerm]);

  useEffect(() => {
    setSelectedItemsSet(new Set<string>(selectedItems || []));
  }, [selectedItems]);

  function handleSearchKeyboard(_direction: UpDown) {
    if (ulRef && ulRef.current) {
      ulRef.current.focus();
    }
  }

  function handleSelection(itemId: string) {
    if (selectedItemsSet.has(itemId)) {
      selectedItemsSet.delete(itemId);
      onSelected(Array.from(selectedItemsSet));
    } else {
      onSelected(orderValues(Array.from(selectedItemsSet).concat(itemId)));
    }
  }

  function handleSelectAll(value: boolean) {
    if (!filteredItems) {
      return;
    }
    filteredItems.forEach((item) => {
      if (value) {
        selectedItemsSet.add(item.id);
      } else {
        selectedItemsSet.delete(item.id);
      }
    });
    onSelected(orderValues(Array.from(selectedItemsSet)));
  }

  return (
    <Fragment>
      {labels.listHeading && (
        <Fragment>
          {allowRefresh && (
            <Grid>
              <h2 className="slds-text-heading_medium slds-grow slds-text-align_center">{labels.listHeading}</h2>
              <div>
                <Tooltip id={`sobject-list-refresh-tooltip`} content={lastRefreshed || ''}>
                  <button
                    type="button"
                    className="slds-button slds-button_icon slds-button_icon-container"
                    aria-label={`Reload ${labels.descriptorPlural}`}
                    disabled={loading || isReloading}
                    onClick={onRefresh}
                  >
                    <Icon
                      type="utility"
                      icon="refresh"
                      description={`Reload ${labels.descriptorPlural}`}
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
          )}
          {!allowRefresh && (
            <h2 className="slds-text-heading_medium slds-grow slds-text-align_center slds-p-top_xx-small slds-p-bottom_xx-small">
              {labels.listHeading}
            </h2>
          )}
        </Fragment>
      )}
      {loading && (
        <div
          className="slds-is-relative"
          css={css`
            min-height: 50px;
          `}
        >
          <Spinner />
        </div>
      )}
      <div>
        {hasError && (
          <p className="slds-p-around_medium slds-text-align_center">
            <span className="slds-text-color_error">There was an error loading {labels.descriptorPlural} for the selected org.</span>
            {errorReattempt && (
              <button type="button" className="slds-button slds-m-left_xx-small" onClick={() => errorReattempt()}>
                Try Again?
              </button>
            )}
          </p>
        )}
        {/* Items that were loaded before are still usable if loading them again failed */}
        {(!hasError || !!items?.length) && items && filteredItems && (
          <Fragment>
            <div className="slds-p-bottom--xx-small">
              <SearchInput
                id={searchInputId}
                placeholder={labels.filter}
                onChange={setSearchTerm}
                onArrowKeyUpDown={handleSearchKeyboard}
              />
              <ShowingCountStatus filteredCount={filteredItems.length} totalCount={items.length} singularNoun={labels.descriptorSingular} />
              {headerContent}
              {allowSelectAll && (
                <div className="slds-text-body_small slds-text-color_weak slds-p-left--xx-small">
                  <Checkbox
                    id={id}
                    checked={
                      filteredItems.length !== 0 &&
                      selectedItemsSet.size >= filteredItems.length &&
                      filteredItems.every((item) => selectedItemsSet.has(item.id))
                    }
                    label="Select All"
                    onChange={handleSelectAll}
                    disabled={disabled || filteredItems.length === 0}
                  />
                  <ItemSelectionSummary
                    items={items.filter((item) => selectedItemsSet.has(item.id)).map((item) => ({ label: item.label, value: item.id }))}
                    disabled={disabled}
                    onClearAll={() => onSelected([])}
                    onClearItem={handleSelection}
                    trailingContent={
                      selectionSets && (
                        <SelectionSetsPopover
                          config={selectionSets}
                          noun={{ singular: labels.descriptorSingular, plural: labels.descriptorPlural }}
                          items={loading ? null : items}
                          getItemId={getListItemId}
                          defaultGetPortableItem={getListItemPortableItem}
                          selectedIds={selectedItems}
                          disabled={disabled}
                          onApply={(ids) => onSelected(orderValues(ids))}
                        />
                      )
                    }
                  />
                </div>
              )}
            </div>
            <AutoFullHeightContainer bottomBuffer={15} {...autoFillContainerProps}>
              <List
                ref={ulRef}
                ariaLabel={labels.listHeading || labels.descriptorPlural}
                items={filteredItems}
                isMultiSelect
                isActive={(item: ListItemType) => selectedItemsSet.has(item.id)}
                onSelected={handleSelection}
                getContent={(item: ListItemType) => {
                  const trailing = itemTrailingRenderer?.(item);
                  return {
                    key: item.id,
                    heading: item.label,
                    subheading: item.secondaryLabel,
                    // Stop click/keyboard propagation so the trailing action doesn't toggle row selection.
                    trailingHeader: trailing ? (
                      <span
                        // Trailing controls are reached with the row-local ArrowRight (see List), NOT Tab —
                        // a per-row popover trigger would otherwise add a tab stop for every list item
                        ref={(node) => {
                          node?.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]').forEach((el) => {
                            el.tabIndex = -1;
                          });
                        }}
                        onClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.stopPropagation();
                          }
                        }}
                      >
                        {trailing}
                      </span>
                    ) : undefined,
                  };
                }}
                searchTerm={searchTerm}
                highlightText
                disabled={disabled}
              />
              {!loading && !items.length && (
                <EmptyState headline={`There are no ${labels.descriptorPlural}`} illustration={<FishIllustration />}></EmptyState>
              )}
              {!loading && !!items.length && !filteredItems.length && (
                <EmptyState headline={`There are no matching ${labels.descriptorPlural}`} subHeading="Adjust your selection."></EmptyState>
              )}
            </AutoFullHeightContainer>
          </Fragment>
        )}
      </div>
    </Fragment>
  );
};

export default ListWithFilterMultiSelect;
