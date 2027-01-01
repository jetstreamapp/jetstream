import { css } from '@emotion/react';
import { multiWordObjectFilter, orderValues } from '@jetstream/shared/utils';
import { DescribeGlobalSObjectResult, Maybe, SelectionSetItem, UpDown } from '@jetstream/types';
import { ForwardedRef, forwardRef, Fragment, FunctionComponent, useEffect, useRef, useState } from 'react';
import Checkbox from '../form/checkbox/Checkbox';
import SearchInput from '../form/search-input/SearchInput';
import EmptyState from '../illustrations/EmptyState';
import AutoFullHeightContainer, { AutoFullHeightContainerProps } from '../layout/AutoFullHeightContainer';
import List from '../list/List';
import { SelectionSetConfig, SelectionSetsPopover } from '../selection-sets/SelectionSetsPopover';
import Tabs from '../tabs/Tabs';
import ItemSelectionSummary from '../widgets/ItemSelectionSummary';
import ShowingCountStatus from '../widgets/ShowingCountStatus';
import Spinner from '../widgets/Spinner';

export interface SobjectListMultiSelectProps {
  sobjects: Maybe<DescribeGlobalSObjectResult[]>;
  selectedSObjects: string[];
  allowSelectAll?: boolean;
  disabled?: boolean;
  loading: boolean;
  errorMessage?: Maybe<string>;
  recentItemsEnabled?: boolean;
  recentItems?: Maybe<DescribeGlobalSObjectResult[]>;
  /** Adds the saved selections button to the "N objects selected" row */
  selectionSets?: SelectionSetConfig<DescribeGlobalSObjectResult>;
  /**
   * Every object a saved selection may resolve to, when `sobjects` is narrowed by a view filter (e.g. custom
   * objects only) - otherwise items hidden by that filter would be reported as missing from the org
   */
  selectionSetItems?: Maybe<DescribeGlobalSObjectResult[]>;
  autoFillContainerProps?: AutoFullHeightContainerProps;
  onSelected: (selectedSObjects: string[]) => void;
  errorReattempt: () => void;
}

const SOBJECTS_NOUN = { singular: 'object', plural: 'objects' };
const getSobjectName = ({ name }: DescribeGlobalSObjectResult) => name;
/** Objects are shown by API name in the selection summary, so sets name them the same way */
const getSobjectPortableItem = ({ name }: DescribeGlobalSObjectResult): SelectionSetItem => ({ key: name, label: name });

export const SobjectListMultiSelect: FunctionComponent<SobjectListMultiSelectProps> = ({
  sobjects: allSobjects,
  selectedSObjects = [],
  allowSelectAll = true,
  disabled = false,
  loading,
  errorMessage,
  recentItemsEnabled,
  recentItems,
  selectionSets,
  selectionSetItems,
  autoFillContainerProps,
  onSelected,
  errorReattempt,
}) => {
  const [activeTab, setActiveTab] = useState<'all' | 'recent'>('all');
  const [searchTerm, setSearchTerm] = useState('');

  const sobjects = recentItemsEnabled && activeTab === 'recent' ? recentItems : allSobjects;

  const [filteredSobjects, setFilteredSobjects] = useState<Maybe<DescribeGlobalSObjectResult[]>>(() => {
    if (sobjects && sobjects?.length > 0 && searchTerm) {
      return sobjects.filter(multiWordObjectFilter(['name', 'label'], searchTerm));
    } else {
      return sobjects;
    }
  });
  const [selectedSObjectSet, setSelectedSObjectSet] = useState<Set<string>>(new Set<string>(selectedSObjects || []));
  const [searchInputId] = useState(() => `object-filter-${Date.now()}`);
  const ulRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (sobjects && sobjects.length > 0 && searchTerm) {
      setFilteredSobjects(sobjects.filter(multiWordObjectFilter(['name', 'label'], searchTerm)));
    } else {
      setFilteredSobjects(sobjects);
    }
  }, [sobjects, searchTerm]);

  useEffect(() => {
    setSelectedSObjectSet(new Set<string>(selectedSObjects || []));
  }, [selectedSObjects]);

  function handleSearchKeyboard(_direction: UpDown) {
    if (ulRef && ulRef.current) {
      ulRef.current.focus();
    }
  }

  function handleSelection(sobjectName: string) {
    if (disabled) {
      return;
    }
    if (selectedSObjectSet.has(sobjectName)) {
      selectedSObjectSet.delete(sobjectName);
      onSelected(Array.from(selectedSObjectSet));
    } else {
      onSelected(orderValues(Array.from(selectedSObjectSet).concat(sobjectName)));
    }
  }

  function handleSelectAll(value: boolean) {
    if (disabled) {
      return;
    }
    filteredSobjects?.forEach((item) => {
      if (value) {
        selectedSObjectSet.add(item.name);
      } else {
        selectedSObjectSet.delete(item.name);
      }
    });
    onSelected(orderValues(Array.from(selectedSObjectSet)));
  }

  return (
    <Fragment>
      {loading && !sobjects && (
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
        {errorMessage && (
          <p className="slds-p-around_medium slds-text-align_center">
            <span className="slds-text-color_error">There was an error loading objects for the selected org.</span>
            <button className="slds-button slds-m-left_xx-small" onClick={() => errorReattempt()}>
              Try Again?
            </button>
          </p>
        )}
        {sobjects && filteredSobjects && (
          <Fragment>
            <div className="slds-p-bottom--xx-small">
              <SearchInput
                id={searchInputId}
                placeholder="Filter Objects"
                onChange={setSearchTerm}
                onArrowKeyUpDown={handleSearchKeyboard}
              />
              <ShowingCountStatus filteredCount={filteredSobjects.length} totalCount={sobjects.length} noun="objects" />
              {allowSelectAll && (
                <div className="slds-text-body_small slds-text-color_weak slds-p-left--xx-small">
                  <Checkbox
                    id="select-all-sobject-multi"
                    checked={
                      filteredSobjects.length !== 0 &&
                      selectedSObjectSet.size >= filteredSobjects.length &&
                      filteredSobjects.every((item) => selectedSObjectSet.has(item.name))
                    }
                    label="Select All"
                    onChange={handleSelectAll}
                    disabled={disabled || filteredSobjects.length === 0}
                  />
                  <ItemSelectionSummary
                    label="object"
                    disabled={disabled}
                    items={Array.from(selectedSObjectSet).map((item) => ({ label: item, value: item }))}
                    onClearAll={() => onSelected([])}
                    onClearItem={handleSelection}
                    trailingContent={
                      selectionSets && (
                        <SelectionSetsPopover
                          config={selectionSets}
                          noun={SOBJECTS_NOUN}
                          items={loading ? null : (selectionSetItems ?? allSobjects)}
                          getItemId={getSobjectName}
                          defaultGetPortableItem={getSobjectPortableItem}
                          selectedIds={selectedSObjects}
                          disabled={disabled}
                          onApply={(names) => onSelected(orderValues(names))}
                        />
                      )
                    }
                  />
                </div>
              )}
            </div>
            {recentItemsEnabled ? (
              <Tabs
                initialActiveId="all"
                onChange={(id) => setActiveTab(id as 'all' | 'recent')}
                tabs={[
                  {
                    id: 'all',
                    title: 'All Objects',
                    titleText: 'View all objects',
                    content: (
                      <AutoFullHeightContainer bottomBuffer={25} {...autoFillContainerProps}>
                        <SobjectListContent
                          ref={ulRef}
                          disabled={disabled}
                          selectedSObjectSet={selectedSObjectSet}
                          filteredSobjects={filteredSobjects}
                          searchTerm={searchTerm}
                          onSelected={handleSelection}
                        />
                      </AutoFullHeightContainer>
                    ),
                  },
                  {
                    id: 'recent',
                    title: 'Recent Objects',
                    titleText: 'View recently used objects',
                    content: (
                      <AutoFullHeightContainer bottomBuffer={25} {...autoFillContainerProps}>
                        <SobjectListContent
                          ref={ulRef}
                          disabled={disabled}
                          selectedSObjectSet={selectedSObjectSet}
                          filteredSobjects={filteredSobjects}
                          searchTerm={searchTerm}
                          onSelected={handleSelection}
                        />
                      </AutoFullHeightContainer>
                    ),
                  },
                ]}
              />
            ) : (
              <AutoFullHeightContainer bottomBuffer={25} {...autoFillContainerProps}>
                <SobjectListContent
                  ref={ulRef}
                  disabled={disabled}
                  selectedSObjectSet={selectedSObjectSet}
                  filteredSobjects={filteredSobjects}
                  searchTerm={searchTerm}
                  onSelected={handleSelection}
                />
              </AutoFullHeightContainer>
            )}
          </Fragment>
        )}
      </div>
    </Fragment>
  );
};

interface SobjectListContentProps {
  disabled?: boolean;
  selectedSObjectSet: Set<string>;
  filteredSobjects: DescribeGlobalSObjectResult[];
  searchTerm: string;
  onSelected: (sobjectName: string) => void;
}

const SobjectListContent = forwardRef(
  (
    { disabled = false, selectedSObjectSet, filteredSobjects, searchTerm, onSelected }: SobjectListContentProps,
    ref: ForwardedRef<HTMLUListElement>,
  ) => {
    return (
      <>
        <List
          ref={ref}
          ariaLabel="Salesforce objects"
          items={filteredSobjects}
          isMultiSelect
          disabled={disabled}
          isActive={(item: DescribeGlobalSObjectResult) => selectedSObjectSet.has(item.name)}
          onSelected={onSelected}
          getContent={(item: DescribeGlobalSObjectResult) => ({
            key: item.name,
            testId: item.name,
            heading: item.label,
            subheading: item.name,
          })}
          searchTerm={searchTerm}
          highlightText
        />
        {!filteredSobjects.length && <EmptyState headline="There are no matching objects" subHeading="Adjust your selection."></EmptyState>}
      </>
    );
  },
);

export default SobjectListMultiSelect;
