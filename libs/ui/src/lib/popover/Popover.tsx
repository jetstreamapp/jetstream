import { css, SerializedStyles } from '@emotion/react';
import { JSX } from '@emotion/react/jsx-runtime';
import {
  arrow,
  autoUpdate,
  flip,
  FloatingFocusManager,
  FloatingPortal,
  offset,
  shift,
  size as sizeMiddleware,
  useClick,
  useDismiss,
  useFloating,
  useInteractions,
  useRole,
  type Placement,
} from '@floating-ui/react';
import { FullWidth, sizeXLarge, SmallMediumLarge } from '@jetstream/types';
import classNames from 'classnames';
import {
  createElement,
  CSSProperties,
  memo,
  ReactNode,
  RefObject,
  useCallback,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useState,
} from 'react';
import { Tooltip, TooltipProps } from '../..';
import { useEscapeToCloseLayer } from '../hooks/useEscapeToCloseLayer';
import { usePortalContext } from '../modal/PortalContext';
import { Icon } from '../widgets/Icon';
import { PopoverReturnFocusContext } from './PopoverReturnFocusContext';

export interface PopoverRef {
  toggle: () => void;
  open: () => void;
  close: () => void;
  isOpen: () => boolean;
}

// TODO: add PopoverHeader and PopoverFooter components
// https://www.lightningdesignsystem.com/components/popovers
export interface PopoverProps {
  ref?: RefObject<PopoverRef | null>;
  testId?: string;
  inverseIcons?: boolean;
  classname?: string;
  containerClassName?: string;
  closeBtnClassName?: string;
  bodyClassName?: string;
  bodyStyle?: SerializedStyles;
  placement?: Placement;
  content: ReactNode;
  header?: React.ReactNode;
  footer?: JSX.Element;
  panelStyle?: CSSProperties;
  buttonProps?: React.HTMLProps<HTMLButtonElement> & { as?: string; 'data-testid'?: string; 'data-grid-inner-focus'?: boolean };
  /** Trap Tab inside the popover until it is explicitly closed (rich dialog-like popovers). */
  trapFocus?: boolean;
  /**
   * For a popover whose content is mainly a code editor: Escape inside the editor first leaves the editor (as the
   * editor announces) and the next Escape closes the popover, instead of closing it and discarding what was typed.
   */
  codeEditorEscapeLeavesEditor?: boolean;
  panelProps?: Omit<React.HTMLProps<HTMLDivElement>, 'children' | 'className' | 'as' | 'refName' | 'onKeyDown'>;
  buttonStyle?: CSSProperties;
  /**
   * If provided, there will be a tooltip on the popover trigger button.
   */
  tooltipProps?: TooltipProps;
  size?: SmallMediumLarge | sizeXLarge | FullWidth;
  /**
   * Additional content to render after the popover content.
   * This is useful for adding elements like a close button or additional actions.
   */
  triggerAfterContent?: ReactNode;
  children: ReactNode;
  onChange?: (isOpen: boolean) => void;
}

/**
 * Height the panel takes with no max-height applied. The body is measured by `scrollHeight`, which is
 * its full content height even while a cap clips it, so the measurement does not flip once the cap is
 * on. The close button is pinned absolutely and takes no space.
 */
function getPopoverNaturalHeight(floating: HTMLElement): number {
  return Array.from(floating.children).reduce((total, child) => {
    if (!(child instanceof HTMLElement) || getComputedStyle(child).position === 'absolute') {
      return total;
    }
    return total + (child.hasAttribute('data-popover-body') ? child.scrollHeight : child.offsetHeight);
  }, 0);
}

const PopoverComponent = ({
  ref,
  testId,
  classname,
  inverseIcons,
  containerClassName,
  closeBtnClassName,
  bodyClassName = 'slds-popover__body',
  bodyStyle,
  placement,
  content,
  header,
  footer,
  panelStyle,
  buttonProps,
  trapFocus = false,
  codeEditorEscapeLeavesEditor,
  panelProps,
  buttonStyle,
  tooltipProps,
  triggerAfterContent,
  children,
  size,
  onChange,
}: PopoverProps) => {
  const { isInPortal, portalRoot } = usePortalContext();
  const returnFocusOverride = useContext(PopoverReturnFocusContext);
  const [isOpen, setIsOpen] = useState(false);
  const [arrowElement, setArrowElement] = useState<HTMLElement | null>(null);

  const {
    refs,
    floatingStyles,
    placement: currentPlacement,
    middlewareData,
    context,
  } = useFloating({
    open: isOpen,
    onOpenChange: (open) => {
      setIsOpen(open);
      if (onChange) {
        onChange(open);
      }
    },
    placement,
    middleware: [
      offset(12),
      flip(),
      shift({ padding: 8 }),
      // Cap the popover to the viewport: at high zoom a popover taller than the screen clips its
      // header/close button off-screen no matter which side flip() picks — instead the panel gets a
      // max-height and its body scrolls (see the flex/overflow rules on the section below).
      // The cap is applied ONLY when the panel would not fit: a scrolling body clips any dropdown
      // (picklist, date picker) that renders inside it without a portal, so it must stay a plain
      // block in the common case.
      sizeMiddleware({
        padding: 8,
        apply({ availableHeight, elements }) {
          const maxHeight = Math.max(150, availableHeight);
          const constrained = getPopoverNaturalHeight(elements.floating) > maxHeight;
          elements.floating.style.maxHeight = constrained ? `${maxHeight}px` : '';
          elements.floating.toggleAttribute('data-popover-constrained', constrained);
        },
      }),
      arrow({
        element: arrowElement,
      }),
    ],
    whileElementsMounted: autoUpdate,
  });

  const { x: arrowX, y: arrowY } = middlewareData.arrow || {};

  const click = useClick(context);
  const dismiss = useDismiss(context, {
    outsidePressEvent: 'mousedown',
    ancestorScroll: false,
    // Escape is owned by useEscapeToCloseLayer below — useDismiss's keydown handler neither
    // consumes the event nor stops the keyup that a hosting Modal closes on
    escapeKey: false,
  });
  const role = useRole(context);
  // Names the dialog from its header content; header-less popovers pass `aria-label` via panelProps
  const headerId = useId();

  const { getReferenceProps, getFloatingProps } = useInteractions([click, dismiss, role]);

  /**
   * Allows a parent component to open or close
   */
  useImperativeHandle(ref, () => {
    return {
      toggle: () => setIsOpen((prev) => !prev),
      open: () => setIsOpen(true),
      close: () => setIsOpen(false),
      isOpen: () => isOpen,
    };
  }, [isOpen]);

  const handleClose = useCallback(() => {
    setIsOpen(false);
  }, []);

  // Escape closes ONLY this popover — consumed at document capture (keydown AND keyup) so a hosting
  // Modal, which closes on Escape keyup, cannot also close on the same press. A layer open INSIDE
  // the popover (combobox, date picker) is above this one on the layer stack and closes first.
  // FloatingFocusManager's returnFocus hands focus back to the trigger when the popover unmounts.
  useEscapeToCloseLayer(
    isOpen,
    () => {
      setIsOpen(false);
      onChange?.(false);
    },
    // A popover action can open a modal (View Record, Manage Assignments) while the popover stays open
    // underneath — Escape inside that modal is the modal's
    { getLayerElement: () => refs.floating.current, codeEditorEscapeLeavesEditor },
  );

  /**
   * Popovers used in modals did not close when clicking outside of them.
   * This is a manual solution to ensure that the popover closes when clicking outside of it.
   */
  useEffect(() => {
    if (!isOpen || !isInPortal) {
      return;
    }

    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Element;
      const popoverElement = refs.floating.current;
      const referenceElement = refs.domReference.current;

      // A menu opened from inside the popover is portaled out of it, so a click on one of its items is not outside
      if (target.closest('[data-portaled-layer]')) {
        return;
      }
      // If click is outside both popover and its trigger
      if (popoverElement && referenceElement && !popoverElement.contains(target) && !referenceElement.contains(target)) {
        setIsOpen(false);
      }
    };

    // Use capture phase to ensure we catch the event before modal
    document.addEventListener('mousedown', handleOutsideClick, true);

    return () => {
      document.removeEventListener('mousedown', handleOutsideClick, true);
    };
  }, [isOpen, refs.floating, refs.domReference, isInPortal]);

  const { as: TriggerElement = 'button', style: triggerStyleFromButtonProps, ...restButtonProps } = buttonProps || {};

  const mergedButtonProps = {
    ...getReferenceProps(),
    ...restButtonProps,
    onClick: (ev: React.MouseEvent<HTMLElement>) => {
      // Call floating-ui's onClick first
      const referenceProps = getReferenceProps();
      'onClick' in referenceProps && typeof referenceProps.onClick === 'function' && referenceProps.onClick?.(ev);
      // Then call any custom onClick from buttonProps
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      'onClick' in restButtonProps && typeof restButtonProps.onClick === 'function' && restButtonProps.onClick?.(ev as any);
    },
    style: { ...triggerStyleFromButtonProps, ...buttonStyle },
  };

  const triggerProps = TriggerElement === 'button' ? { ...mergedButtonProps, type: 'button' as const } : mergedButtonProps;

  const triggerElement = createElement(TriggerElement, { ref: refs.setReference, ...triggerProps }, children);

  return (
    <span className={classNames('slds-is-relative', classname)}>
      {tooltipProps ? <Tooltip {...tooltipProps}>{triggerElement}</Tooltip> : triggerElement}
      {triggerAfterContent}
      {isOpen && (
        <FloatingPortal root={portalRoot}>
          <FloatingFocusManager context={context} modal={trapFocus} returnFocus={returnFocusOverride ?? true}>
            {/* Popovers nested in this panel return focus to their own triggers, not to this popover's override */}
            <PopoverReturnFocusContext.Provider value={null}>
              <section
                ref={refs.setFloating}
                data-testid={testId}
                style={{ ...floatingStyles, ...panelStyle }}
                {...getFloatingProps()}
                aria-labelledby={header ? headerId : undefined}
                className={classNames('slds-popover', size ? `slds-popover_${size}` : undefined, containerClassName)}
                css={css`
                  /* Pairs with the size() middleware max-height: header/footer stay pinned and the
                   body scrolls when the popover is taller than the viewport (high zoom). Scrolling is
                   opted into per measurement — a scroll container clips non-portaled dropdowns. */
                  display: flex;
                  flex-direction: column;
                  &[data-popover-constrained] > [data-popover-body] {
                    overflow-y: auto;
                    min-height: 0;
                  }
                  /* The close button is positioned by slds-float_right, but floats are IGNORED on flex
                   items — as a flex child it stacked above the header at the top-left. Pin it to the
                   corner instead; its SLDS 0.25rem margin reproduces the floated inset exactly. */
                  & > .slds-popover__close {
                    position: absolute;
                    top: 0;
                    right: 0;
                  }
                  &[data-placement^='right'] {
                    .popover-arrow {
                      left: -0.5rem;
                      &::after {
                        box-shadow: -1px 1px 2px 0 rgb(0 0 0 / 16%);
                      }
                    }
                  }

                  &[data-placement^='left'] {
                    .popover-arrow {
                      right: -0.5rem;
                      &::after {
                        box-shadow: 1px -1px 2px 0 rgb(0 0 0 / 16%);
                      }
                    }
                  }

                  &[data-placement^='top'] {
                    .popover-arrow {
                      bottom: -0.5rem;
                      &::after {
                        box-shadow: 2px 2px 4px 0 rgb(0 0 0 / 16%);
                      }
                      ${
                        footer?.props?.className?.includes('slds-popover__footer') &&
                        !containerClassName?.includes('_error') &&
                        !containerClassName?.includes('_warning') &&
                        !containerClassName?.includes('_walkthrough') &&
                        `&::before {
              background-color: var(--slds-s-container-footer-color-background, var(--slds-g-color-surface-container-2, #f3f2f2));
            }`
                      }
                    }
                  }

                  &[data-placement^='bottom'] {
                    .popover-arrow {
                      top: -0.5rem;
                      &::after {
                        box-shadow: -1px -1px 0 0 rgb(0 0 0 / 16%);
                      }
                      ${
                        containerClassName?.includes('_error') &&
                        `&::before {
              background-color: var(--slds-g-color-error-container-1, #ba0517);
            }`
                      }
                      ${
                        containerClassName?.includes('_warning') &&
                        `&::before {
              background-color: var(--slds-g-color-warning-container-1, #fe9339);
            }`
                      }
                      ${
                        containerClassName?.includes('_walkthrough') &&
                        `&::before {
              background-color: var(--slds-g-color-surface-inverse-1, #032d60);
            }`
                      }
                    }
                  }
                `}
                data-placement={currentPlacement}
                {...panelProps}
              >
                {/* CLOSE BUTTON */}
                <button
                  className={classNames(
                    'slds-button slds-button_icon slds-button_icon-small slds-float_right slds-popover__close',
                    {
                      'slds-button_icon-inverse': inverseIcons,
                    },
                    closeBtnClassName,
                  )}
                  title="Close dialog"
                  onClick={handleClose}
                  type="button"
                >
                  <Icon type="utility" icon="close" className="slds-button__icon" omitContainer />
                  <span className="slds-assistive-text">Close dialog</span>
                </button>
                {/* CONTENT */}
                {header && <div id={headerId}>{header}</div>}
                <div css={bodyStyle} className={bodyClassName} data-popover-body>
                  {content}
                </div>
                {footer}
                {/* ARROW */}
                <div
                  css={css`
                    position: absolute;
                    width: 1rem;
                    height: 1rem;
                    background: inherit;
                    visibility: hidden;
                    &::before {
                      visibility: visible;
                      content: '';
                      transform: rotate(45deg);
                      position: absolute;
                      width: 1rem;
                      height: 1rem;
                      background: inherit;
                    }
                    &::after {
                      visibility: visible;
                      content: '';
                      transform: rotate(45deg);
                      position: absolute;
                      width: 1rem;
                      height: 1rem;
                    }
                  `}
                  className="popover-arrow"
                  ref={setArrowElement}
                  style={{
                    position: 'absolute',
                    left: arrowX != null ? `${arrowX}px` : '',
                    top: arrowY != null ? `${arrowY}px` : '',
                  }}
                ></div>
              </section>
            </PopoverReturnFocusContext.Provider>
          </FloatingFocusManager>
        </FloatingPortal>
      )}
    </span>
  );
};

/**
 * Memoized so a parent re-render with shallow-equal props doesn't re-run the floating-ui hooks. The
 * benefit only materializes when props (notably `content`/`children`) are referentially stable —
 * inline JSX defeats the shallow comparison. In the query-results id/name link cells the real win is
 * the upstream `GridCell` memo boundary gating re-renders; this wrapper is defensive for callers that
 * do pass stable props.
 */
export const Popover = memo(PopoverComponent);
