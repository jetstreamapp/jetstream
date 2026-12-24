import { menuItemSelectScroll, useDebounce } from '@jetstream/shared/ui-utils';
import { ListItem, Maybe } from '@jetstream/types';
import isNumber from 'lodash/isNumber';
import { createRef, FunctionComponent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Combobox, ComboboxPropsRef, ComboboxSharedProps } from './Combobox';
import { ComboboxListItem } from './ComboboxListItem';

const defaultSelectedItemLabelFn = (item: ListItem) => item.label;
const defaultSelectedItemTitleFn = (item: ListItem) => item.title;

export interface ComboboxWithItemsTypeAheadProps {
  comboboxProps: ComboboxSharedProps;
  items: ListItem[];
  selectedItemId: Maybe<string>;
  /** called when search filter changes to fetch new items */
  onSearch: (filter: string) => Promise<void>;
  /** Used to customize what shows upon selection */
  selectedItemLabelFn?: (item: ListItem) => string;
  selectedItemTitleFn?: (item: ListItem) => string;
  onSelected: (item: ListItem | null) => void;
  onClose?: () => void;
}

export const ComboboxWithItemsTypeAhead: FunctionComponent<ComboboxWithItemsTypeAheadProps> = ({
  comboboxProps,
  items,
  selectedItemId,
  onSearch,
  selectedItemLabelFn = defaultSelectedItemLabelFn,
  selectedItemTitleFn = defaultSelectedItemTitleFn,
  onSelected,
  onClose,
}) => {
  const [loading, setLoading] = useState(false);
  const comboboxRef = useRef<ComboboxPropsRef>(null);
  const latestSearchId = useRef(0);
  const [filterTextNonDebounced, setFilterText] = useState<string>('');
  const filterText = useDebounce(filterTextNonDebounced, 300);
  // Derived during render rather than mirrored into state with effects — see ComboboxWithItems
  // for why the effect-synced version risked "Maximum update depth exceeded".
  const selectedItem: Maybe<ListItem> = useMemo(
    () => (selectedItemId ? items.find((item) => item.id === selectedItemId) : null),
    [items, selectedItemId],
  );
  const selectedItemLabel = selectedItem ? selectedItemLabelFn(selectedItem) : null;
  const selectedItemTitle = selectedItem ? selectedItemTitleFn(selectedItem) || '' : null;
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const refs = useMemo(() => items.map(() => createRef<HTMLLIElement>()), [items]);

  const search = useCallback(
    async (searchTerm: string) => {
      const searchId = ++latestSearchId.current;
      setLoading(true);
      try {
        await onSearch(searchTerm);
      } catch {
        // onSearch owns reporting its own errors
      }
      // An earlier search finishing must not hide that the latest one is still running
      if (searchId === latestSearchId.current) {
        setLoading(false);
      }
    },
    [onSearch],
  );

  useEffect(() => {
    setFocusedIndex(null);
    search(filterText);
  }, [filterText, search]);

  // Enter from the input picks the first selectable option (see ComboboxWithItems for why it closes explicitly)
  const onInputEnter = useCallback(() => {
    const item = items.find((listItem) => !listItem.disabled);
    if (item) {
      onSelected(item);
      comboboxRef.current?.close();
    }
  }, [onSelected, items]);

  function handleClear() {
    onSelected(null);
    search('');
    comboboxProps?.onClear?.();
  }

  const handleKeyboardNavigation = (action: 'up' | 'down' | 'right' | 'enter') => {
    // if loading, items may not be ready yet and when they are ready it can cause issues with navigation
    if (comboboxProps?.loading) {
      return;
    }
    let tempFocusedIndex = focusedIndex;
    const maxIndex = items.length - 1;
    switch (action) {
      case 'down': {
        if (tempFocusedIndex == null) {
          tempFocusedIndex = 0;
        } else {
          tempFocusedIndex++;
        }
        break;
      }
      case 'up': {
        if (tempFocusedIndex == null) {
          tempFocusedIndex = maxIndex;
        } else {
          tempFocusedIndex--;
        }
        break;
      }
      case 'enter': {
        // A disabled option is announced as disabled and must not activate — mirrors the
        // pointer guard in ComboboxListItem
        if (isNumber(focusedIndex) && items[focusedIndex]?.disabled) {
          return;
        }
        if (isNumber(tempFocusedIndex)) {
          tempFocusedIndex = null;
          setFocusedIndex(tempFocusedIndex);
        }
        if (isNumber(focusedIndex)) {
          const item = items[focusedIndex];
          onSelected(item);
          setFocusedIndex(null);
          // close() fires the Combobox onClose handler below, which notifies this component's onClose
          comboboxRef.current?.close();
          return;
        }
        break;
      }
      default:
        break;
    }

    if (isNumber(tempFocusedIndex)) {
      if (tempFocusedIndex < 0) {
        // set to max item
        tempFocusedIndex = maxIndex;
      } else if (tempFocusedIndex > maxIndex) {
        // if > max item
        tempFocusedIndex = 0;
      }
      refs[tempFocusedIndex]?.current?.focus();
    }
    if (tempFocusedIndex !== focusedIndex) {
      setFocusedIndex(tempFocusedIndex);
    }
    const divContainerEl = comboboxRef.current?.getRefs().divContainerEl;
    if (divContainerEl?.current && isNumber(tempFocusedIndex)) {
      menuItemSelectScroll({
        container: divContainerEl.current,
        focusedIndex: tempFocusedIndex,
      });
    }
  };

  return (
    <Combobox
      ref={comboboxRef}
      {...comboboxProps}
      loading={loading}
      selectedItemLabel={selectedItemLabel}
      selectedItemTitle={selectedItemTitle}
      onKeyboardNavigation={handleKeyboardNavigation}
      onFilterInputChange={setFilterText}
      // Deliberate exception to the ComboboxWithItems close contract: the filter is NOT reset here,
      // because filter text drives onSearch — clearing it would fire a server fetch on every close
      onClose={() => {
        setFocusedIndex(null);
        comboboxProps.onClose?.();
        onClose?.();
      }}
      onInputEnter={onInputEnter}
      onClear={handleClear}
      showSelectionAsButton
    >
      {items.map((item, i) => (
        <ComboboxListItem
          key={item.id}
          ref={refs[i]}
          id={item.id}
          label={item.label}
          secondaryLabel={item.secondaryLabel}
          secondaryLabelOnNewLine={item.secondaryLabelOnNewLine}
          selected={item === selectedItem}
          disabled={item.disabled}
          onSelection={(_id) => {
            onSelected(item);
            comboboxRef.current?.close();
          }}
        />
      ))}
    </Combobox>
  );
};

export default ComboboxWithItemsTypeAhead;
