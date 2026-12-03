import {
  focusElementFromRefWhenAvailable,
  getFlattenedListItemsById,
  menuItemSelectScroll,
  useFuzzySearchFilter,
} from '@jetstream/shared/ui-utils';
import { NOOP } from '@jetstream/shared/utils';
import { ListItem, Maybe } from '@jetstream/types';
import isNumber from 'lodash/isNumber';
import { createRef, forwardRef, useCallback, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { Combobox, ComboboxPropsRef, ComboboxSharedProps } from './Combobox';
import { ComboboxListItem, ComboboxListItemProps } from './ComboboxListItem';
import { ComboboxListItemHeading } from './ComboboxListItemHeading';

const CREATE_ITEM_ID = '__combobox-create-item__';

const defaultSelectedItemLabelFn = (item: ListItem) => item.label;
const defaultSelectedItemTitleFn = (item: ListItem) => item.title;

export interface ComboboxWithItemsRef {
  clearSearchTerm: () => void;
}

export interface ComboboxWithItemsProps {
  comboboxProps: ComboboxSharedProps;
  items: ListItem[];
  selectedItemId?: string | null;
  /** Heading for list (just like grouped items) */
  heading?: {
    label: string;
    actionLabel?: string;
    onActionClick?: () => void;
  };
  /** Function called for each item to customize the props of <ComboboxListItem /> */
  itemProps?: (item: ListItem) => Partial<ComboboxListItemProps>;
  /** Used to customize what shows upon selection */
  selectedItemLabelFn?: (item: ListItem) => string;
  selectedItemTitleFn?: (item: ListItem) => Maybe<string>;
  /**
   * Lets the user add a value that is not in `items`. While the typed text matches no item label exactly, a
   * "create" option is listed - first when nothing contains the text (so Enter creates it), otherwise last.
   * Choosing it calls `onCreate` with the trimmed text instead of `onSelected`.
   */
  createItem?: {
    getLabel: (text: string) => string;
    onCreate: (text: string) => void;
    /** Return false to withhold the create option, e.g. for a value already chosen but not listed in `items` */
    canCreate?: (text: string) => boolean;
  };
  onSelected: (item: ListItem) => void;
  onClose?: () => void;
}

/**
 * Combobox wrapper to simplify the creation of a combobox
 * This allow text filtering/search with a simple picklist like interaction
 *
 * Does not support groups
 */
export const ComboboxWithItems = forwardRef<ComboboxWithItemsRef, ComboboxWithItemsProps>(
  (
    {
      comboboxProps,
      items,
      selectedItemId,
      heading,
      itemProps = NOOP,
      selectedItemLabelFn = defaultSelectedItemLabelFn,
      selectedItemTitleFn = defaultSelectedItemTitleFn,
      createItem,
      onSelected,
      onClose,
    },
    ref,
  ) => {
    const comboboxRef = useRef<ComboboxPropsRef>(null);
    const [filterText, setFilterText] = useState<string>('');
    const filteredItems = useFuzzySearchFilter(items, filterText);
    const createText = createItem ? filterText.trim() : '';
    const createOptionItem = useMemo((): ListItem | null => {
      if (!createItem || !createText) {
        return null;
      }
      const lowerCaseText = createText.toLowerCase();
      if (items.some(({ label }) => label.toLowerCase() === lowerCaseText) || createItem.canCreate?.(createText) === false) {
        return null;
      }
      return { id: CREATE_ITEM_ID, label: createItem.getLabel(createText), value: createText };
    }, [createItem, createText, items]);
    // Decided from the raw text rather than the debounced fuzzy results, so a quick type-then-Enter creates the value
    const createOptionFirst = useMemo(() => {
      const lowerCaseText = createText.toLowerCase();
      return !!createOptionItem && !items.some(({ label }) => label.toLowerCase().includes(lowerCaseText));
    }, [createOptionItem, createText, items]);
    const visibleItems = useMemo(() => {
      if (!createOptionItem) {
        return filteredItems;
      }
      return createOptionFirst ? [createOptionItem, ...filteredItems] : [...filteredItems, createOptionItem];
    }, [createOptionFirst, createOptionItem, filteredItems]);

    const handleSelected = useCallback(
      (item: ListItem) => {
        if (createItem && item.id === CREATE_ITEM_ID) {
          createItem.onCreate(item.value);
        } else {
          onSelected(item);
        }
      },
      [createItem, onSelected],
    );
    // Derived during render rather than mirrored into state with effects. The effect-synced version
    // had selectedItemLabelFn/selectedItemTitleFn in its dependencies — callers usually pass inline
    // functions, so it dispatched a setState after every parent re-render, which counts toward
    // React's nested-update limit and escalated to "Maximum update depth exceeded" during long
    // update cascades.
    const itemsById = useMemo(() => getFlattenedListItemsById(items), [items]);
    const selectedItem: Maybe<ListItem> = selectedItemId ? itemsById[selectedItemId] : null;
    const selectedItemLabel = selectedItem ? selectedItemLabelFn(selectedItem) : null;
    const selectedItemTitle = selectedItem ? selectedItemTitleFn(selectedItem) || '' : null;
    // Focus is tracked by item id because the debounced filter results can re-order or shrink visibleItems after an
    // arrow key - a stored index would then point at a different option, or past the end of the list
    const [focusedItemId, setFocusedItemId] = useState<string | null>(null);
    const focusedItemIndex = focusedItemId == null ? -1 : visibleItems.findIndex(({ id }) => id === focusedItemId);
    const focusedIndex = focusedItemIndex >= 0 ? focusedItemIndex : null;
    const setFocusedIndex = (index: number | null) => setFocusedItemId(index == null ? null : (visibleItems[index]?.id ?? null));
    const refs = useMemo(() => visibleItems.map(() => createRef<HTMLLIElement>()), [visibleItems]);

    useImperativeHandle<unknown, ComboboxWithItemsRef>(
      ref,
      () => ({
        clearSearchTerm: () => {
          setFilterText('');
          comboboxRef.current?.clearInputText();
        },
      }),
      [],
    );

    // Reset the filter on close: without this, reopening the dropdown briefly showed the previous
    // search's subset and then jumped when the full list replaced it.
    // This is the ONLY close notification path — Combobox fires it for natural closes AND from the
    // imperative close(), so selection handlers must not also call onClose (that double-fired it).
    const handleClose = useCallback(() => {
      setFilterText('');
      setFocusedItemId(null);
      comboboxRef.current?.clearInputText();
      comboboxProps.onClose?.();
      onClose?.();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [comboboxProps.onClose, onClose]);

    // Typing changes (and re-orders) visibleItems, so a focused index from before the filter
    // points at a different item — without the reset, ArrowDown resumed from the stale position
    const handleInputChange = useCallback((value: string) => {
      setFilterText(value);
      setFocusedItemId(null);
    }, []);

    // Enter from the input picks the first selectable option. Close explicitly: the close-on-selection
    // effect only fires when the selected label CHANGES, so re-selecting the current item left the list open
    // An exact label match wins: the fuzzy results are debounced, so a quick type-then-Enter would otherwise pick the
    // first item of the stale, unfiltered list instead of the one the user typed
    const onInputEnter = useCallback(() => {
      const lowerCaseText = filterText.trim().toLowerCase();
      const exactMatch = lowerCaseText
        ? items.find(({ label, disabled }) => !disabled && label.toLowerCase() === lowerCaseText)
        : undefined;
      const item = exactMatch ?? visibleItems.find((visibleItem) => !visibleItem.disabled);
      if (item) {
        handleSelected(item);
        if (!item.isDrillInItem) {
          comboboxRef.current?.close();
        }
      }
    }, [filterText, handleSelected, items, visibleItems]);

    const handleKeyboardNavigation = (action: 'up' | 'down' | 'right' | 'enter') => {
      // if loading, items may not be ready yet and when they are ready it can cause issues with navigation
      if (comboboxProps?.loading) {
        return;
      }
      let tempFocusedIndex = focusedIndex;
      const maxIndex = visibleItems.length - 1;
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
        // Right drills-in
        case 'right': {
          if (isNumber(focusedIndex) && visibleItems[focusedIndex].isDrillInItem) {
            const item = visibleItems[focusedIndex];
            handleSelected(item);
            setFocusedIndex(null);
            if (comboboxRef.current?.getRefs().inputEl) {
              // if focused too fast, then the input will get the keydown event and select the first item
              setTimeout(() => {
                focusElementFromRefWhenAvailable(comboboxRef.current?.getRefs().inputEl);
              }, 50);
            }
          }

          break;
        }
        case 'enter': {
          // A disabled option is announced as disabled and must not activate — mirrors the
          // pointer guard in ComboboxListItem
          if (isNumber(focusedIndex) && visibleItems[focusedIndex]?.disabled) {
            return;
          }
          if (isNumber(tempFocusedIndex)) {
            tempFocusedIndex = null;
            setFocusedIndex(tempFocusedIndex);
          }
          if (isNumber(focusedIndex)) {
            const item = visibleItems[focusedIndex];
            handleSelected(item);
            setFocusedIndex(null);
            if (item.isDrillInItem) {
              if (comboboxRef.current?.getRefs().inputEl) {
                // if focused too fast, then the input will get the keydown event and select the first item
                setTimeout(() => {
                  focusElementFromRefWhenAvailable(comboboxRef.current?.getRefs().inputEl);
                }, 50);
              }
            } else {
              comboboxRef.current?.close();
            }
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

    function handleHeadingClick() {
      heading?.onActionClick && heading.onActionClick();
      // Ensure next cycle so that input does not get keyup event
      setTimeout(() => {
        focusElementFromRefWhenAvailable(comboboxRef.current?.getRefs().inputEl);
      }, 50);
    }

    return (
      <Combobox
        ref={comboboxRef}
        {...comboboxProps}
        selectedItemLabel={selectedItemLabel}
        selectedItemTitle={selectedItemTitle}
        isEmpty={visibleItems.length === 0}
        onKeyboardNavigation={handleKeyboardNavigation}
        onInputChange={handleInputChange}
        onInputEnter={onInputEnter}
        onClose={handleClose}
      >
        {heading && <ComboboxListItemHeading label={heading.label} actionLabel={heading.actionLabel} onActionClick={handleHeadingClick} />}
        {visibleItems.map((item, i) =>
          !item.customRenderer ? (
            <ComboboxListItem
              key={item.id}
              ref={refs[i]}
              id={item.id}
              label={item.label}
              secondaryLabel={item.secondaryLabel}
              secondaryLabelOnNewLine={item.secondaryLabelOnNewLine}
              tertiaryLabel={item.tertiaryLabel}
              isDrillInItem={item.isDrillInItem}
              selected={item === selectedItem}
              disabled={item.disabled}
              onSelection={(_id) => {
                handleSelected(item);
                if (!item.isDrillInItem) {
                  comboboxRef.current?.close();
                }
              }}
              {...(item.id === CREATE_ITEM_ID ? undefined : itemProps(item))}
            />
          ) : (
            <ComboboxListItem
              key={item.id}
              ref={refs[i]}
              id={item.id}
              selected={item === selectedItem}
              disabled={item.disabled}
              onSelection={(_id) => {
                handleSelected(item);
                if (!item.isDrillInItem) {
                  comboboxRef.current?.close();
                }
              }}
              {...(item.id === CREATE_ITEM_ID ? undefined : itemProps(item))}
            >
              {item.customRenderer(item)}
            </ComboboxListItem>
          ),
        )}
      </Combobox>
    );
  },
);

export default ComboboxWithItems;
