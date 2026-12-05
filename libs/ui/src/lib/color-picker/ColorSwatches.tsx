import { css } from '@emotion/react';
import {
  isArrowDownKey,
  isArrowLeftKey,
  isArrowRightKey,
  isArrowUpKey,
  isEndKey,
  isEnterOrSpace,
  isHomeKey,
} from '@jetstream/shared/ui-utils';
import { FocusEvent, KeyboardEvent, useRef, useState } from 'react';

export interface ColorSwatchItem {
  id: string;
  /** Omit to render a "no color" swatch (white with a diagonal slash) */
  color?: string;
  /** Accessible name and tooltip, e.g. "Red" */
  label: string;
}

export interface ColorSwatchesProps {
  className?: string;
  /** Accessible name for the group of swatches */
  label: string;
  items: ColorSwatchItem[];
  selectedItem?: string;
  onSelection: (item: ColorSwatchItem) => void;
}

/**
 * Inline single-select swatch picker.
 * Rendered as a horizontal listbox: arrow keys move focus, Enter/Space selects. Selection does not follow focus
 * because consumers typically persist the choice immediately.
 */
export const ColorSwatches = ({ className, label, items = [], selectedItem, onSelection }: ColorSwatchesProps) => {
  const optionRefs = useRef<(HTMLLIElement | null)[]>([]);
  const selectedIndex = items.findIndex(({ id }) => id === selectedItem);
  // Roving tabindex: Tab lands on the selected swatch, then arrow keys move from there
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const tabbableIndex = focusedIndex ?? Math.max(selectedIndex, 0);

  function focusOption(index: number) {
    setFocusedIndex(index);
    optionRefs.current[index]?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLLIElement>, index: number) {
    const lastIndex = items.length - 1;
    if (isArrowRightKey(event) || isArrowDownKey(event)) {
      event.preventDefault();
      focusOption(index === lastIndex ? 0 : index + 1);
    } else if (isArrowLeftKey(event) || isArrowUpKey(event)) {
      event.preventDefault();
      focusOption(index === 0 ? lastIndex : index - 1);
    } else if (isHomeKey(event)) {
      event.preventDefault();
      focusOption(0);
    } else if (isEndKey(event)) {
      event.preventDefault();
      focusOption(lastIndex);
    } else if (isEnterOrSpace(event)) {
      event.preventDefault();
      // A held key auto-repeats keydown; select once so consumers don't fire overlapping saves
      if (!event.repeat) {
        onSelection(items[index]);
      }
    }
  }

  function handleBlur(event: FocusEvent<HTMLUListElement>) {
    // Leaving the group resets the tab stop back to the selected swatch
    if (!event.currentTarget.contains(event.relatedTarget)) {
      setFocusedIndex(null);
    }
  }

  return (
    <ul className={className} css={listCss} role="listbox" aria-label={label} aria-orientation="horizontal" onBlur={handleBlur}>
      {items.map((item, i) => (
        <li
          key={item.id}
          ref={(el) => {
            optionRefs.current[i] = el;
          }}
          css={[swatchCss, item.color ? undefined : noColorSwatchCss]}
          style={item.color ? { backgroundColor: item.color } : undefined}
          role="option"
          aria-label={item.label}
          aria-selected={i === selectedIndex}
          title={item.label}
          tabIndex={i === tabbableIndex ? 0 : -1}
          onFocus={() => setFocusedIndex(i)}
          onKeyDown={(event) => handleKeyDown(event, i)}
          onClick={() => onSelection(item)}
        />
      ))}
    </ul>
  );
};

const listCss = css`
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  /* Room for the selection/focus ring, which sits outside the swatch */
  padding: 4px;
`;

const swatchCss = css`
  width: 1.25rem;
  height: 1.25rem;
  border-radius: 0.25rem;
  cursor: pointer;
  /* Keeps white and very light colors visible against the background (50% black meets 3:1 non-text contrast) */
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.5);

  &[aria-selected='true'] {
    outline: 2px solid var(--slds-g-color-neutral-base-10, #181818);
    outline-offset: 2px;
  }

  &:focus-visible {
    outline: 2px solid var(--slds-g-color-brand-base-50, #1b96ff);
    outline-offset: 2px;
  }
`;

const noColorSwatchCss = css`
  background:
    linear-gradient(
      to top right,
      transparent calc(50% - 1px),
      var(--slds-g-color-error-base-40, #ba0517) calc(50% - 1px),
      var(--slds-g-color-error-base-40, #ba0517) calc(50% + 1px),
      transparent calc(50% + 1px)
    ),
    var(--slds-g-color-neutral-base-100, #fff);
`;

export default ColorSwatches;
