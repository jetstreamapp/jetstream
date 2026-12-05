import { css, SerializedStyles } from '@emotion/react';
import {
  FloatingFocusManager,
  FloatingOverlay,
  FloatingPortal,
  useDismiss,
  useFloating,
  useId,
  useInteractions,
  useRole,
} from '@floating-ui/react';
import { isEscapeKey, isImeComposing } from '@jetstream/shared/ui-utils';
import { Maybe, SizeSmMdLg } from '@jetstream/types';
import classNames from 'classnames';
import { KeyboardEvent, ReactNode, RefObject, useEffect, useRef, useState } from 'react';
import { ariaDisabledButtonProps } from '../form/button/aria-disabled-button.utils';
import { PopoverReturnFocusContext } from '../popover/PopoverReturnFocusContext';
import Icon from '../widgets/Icon';
import { PortalProvider } from './PortalContext';

const OPENER_SELECTOR = 'button, a[href], [role="button"], [tabindex]';

/**
 * Safari and Firefox on macOS do not focus a button when it is clicked, so by the time a modal mounts the control that
 * opened it is not `document.activeElement` and there is nothing to hand focus back to on close (it lands on <body>, and
 * the next Tab starts from the top of the page). Remember the control the pointer last pressed so the modal can still
 * find its opener. Any focus change makes `activeElement` authoritative again, so the memory is dropped then.
 */
let lastPointerPressedControl: HTMLElement | null = null;
if (typeof document !== 'undefined') {
  document.addEventListener(
    'pointerdown',
    ({ target }) => {
      lastPointerPressedControl = target instanceof Element ? target.closest<HTMLElement>(OPENER_SELECTOR) : null;
    },
    true,
  );
  document.addEventListener(
    'focusin',
    () => {
      lastPointerPressedControl = null;
    },
    true,
  );
}

function getOpenerElement(): HTMLElement | null {
  const { activeElement } = document;
  if (activeElement instanceof HTMLElement && activeElement !== document.body) {
    return activeElement;
  }
  return lastPointerPressedControl?.isConnected ? lastPointerPressedControl : null;
}

export interface ModalProps {
  testId?: string;
  className?: string;
  classStyles?: SerializedStyles;
  /**
   * Used to hide the modal without destroying modal state.
   * Generally used to open a second modal (e.g. file download)
   * Since nothing is rendered, ensure the secondary modals are rendered in a different tree.
   */
  hide?: boolean;
  header?: Maybe<string | React.ReactNode>;
  tagline?: Maybe<string | React.ReactNode>;
  footer?: React.ReactNode;
  directionalFooter?: boolean;
  containerClassName?: string;
  footerClassName?: string;
  size?: SizeSmMdLg;
  closeDisabled?: boolean;
  closeOnEsc?: boolean;
  closeOnBackdropClick?: boolean;
  overrideZIndex?: number;
  /**
   * Element to focus when the modal opens instead of its first tabbable element (the close button).
   * Use this rather than `autoFocus` on a field: React applies `autoFocus` before floating-ui records which
   * element opened the modal, so an autofocused field becomes the return-focus target and focus is lost on close.
   */
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
  onClose: () => void;
}

function getSizeClass(size?: SizeSmMdLg) {
  switch (size) {
    case 'sm':
      return 'slds-modal_small';
    case 'md':
      return 'slds-modal_medium';
    case 'lg':
      return 'slds-modal_large';
    default:
      return '';
  }
}

export const Modal = ({
  testId,
  className,
  classStyles,
  hide,
  header,
  tagline,
  footer,
  directionalFooter,
  containerClassName,
  footerClassName,
  size,
  closeDisabled,
  closeOnEsc = true,
  closeOnBackdropClick = true,
  overrideZIndex,
  initialFocus,
  children,
  onClose,
}: ModalProps) => {
  const modalId = useId();
  const titleId = useId();

  // The element that opened the modal, captured during the first render — before any child with
  // `autoFocus` mounts. floating-ui records its return-focus target one render later, so a child that
  // autofocuses becomes that target and, being gone with the modal, leaves focus on <body> at close.
  const [openerAtMount] = useState(getOpenerElement);
  useEffect(() => {
    if (hide) {
      return;
    }
    return () => {
      // Two frames: floating-ui hands focus back in its own animation frame first. Only step in when
      // that left focus nowhere — a click elsewhere or a follow-up modal already owns it otherwise.
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (document.activeElement === document.body && openerAtMount?.isConnected) {
            openerAtMount.focus();
          }
        });
      });
    };
  }, [hide, openerAtMount]);

  const { refs, context } = useFloating<HTMLElement>({
    open: !hide,
    onOpenChange: (open) => {
      if (!open && !closeDisabled) {
        onClose();
      }
    },
  });

  const dismiss = useDismiss(context, {
    enabled: !closeDisabled,
    escapeKey: closeOnEsc,
    // Toasts render above the backdrop, so dismissing one must not count as a click outside the modal
    outsidePress: closeOnBackdropClick
      ? (event) => !(event.target instanceof Element && event.target.closest('.slds-notify_container'))
      : false,
  });

  const role = useRole(context, { role: 'dialog' });

  const { getFloatingProps } = useInteractions([dismiss, role]);
  const floatingProps = getFloatingProps();

  // Prevent body scroll when modal is open
  useEffect(() => {
    if (!hide) {
      const originalOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => {
        document.body.style.overflow = originalOverflow;
      };
    }
  }, [hide]);

  // Escape closes on keyup only when the modal also saw that press's keydown. A widget inside that handled
  // the keydown and stopped it owns the whole press: a code editor dismissing its autocomplete or clearing a
  // selection must not also close the modal, discarding an edit in progress. An Escape that cancels an IME
  // conversion is typing, not a request to close (floating-ui's keydown dismissal skips it too).
  const escapeKeyDownSeenRef = useRef(false);

  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (isEscapeKey(event)) {
      escapeKeyDownSeenRef.current = !event.defaultPrevented && !isImeComposing(event.nativeEvent);
    }
  }

  function handleKeyUp(event: KeyboardEvent<HTMLElement>) {
    if (!isEscapeKey(event)) {
      return;
    }
    const sawKeyDown = escapeKeyDownSeenRef.current;
    escapeKeyDownSeenRef.current = false;
    if (sawKeyDown && !closeDisabled && closeOnEsc) {
      onClose();
    }
  }

  function handleBackdropClick(event: React.MouseEvent<HTMLDivElement>) {
    if (!closeDisabled && closeOnBackdropClick && event.target === event.currentTarget) {
      onClose();
    }
  }

  if (hide) {
    return null;
  }

  return (
    <PortalProvider portalRoot={refs.floating.current as HTMLElement | null}>
      {/* A modal is its own focus scope: popovers inside it must not inherit a header "More" return-focus target */}
      <PopoverReturnFocusContext.Provider value={null}>
        <FloatingPortal>
          <FloatingOverlay
            className="slds-backdrop slds-backdrop_open"
            lockScroll
            style={{
              zIndex: overrideZIndex ? overrideZIndex - 1 : undefined,
            }}
            onClick={handleBackdropClick}
          >
            <FloatingFocusManager context={context} modal initialFocus={initialFocus} returnFocus>
              <section
                ref={refs.setFloating}
                {...floatingProps}
                onKeyDownCapture={(event) => {
                  // Forget the previous press before children run: one whose keyup a child stopped would otherwise
                  // leave the flag set, and a later Escape that a child swallows would close the modal on its keyup
                  if (isEscapeKey(event)) {
                    escapeKeyDownSeenRef.current = false;
                  }
                }}
                onKeyDown={(event) => {
                  // useDismiss handles Escape through the floating element's onKeyDown as well
                  (floatingProps.onKeyDown as ((event: KeyboardEvent<HTMLElement>) => void) | undefined)?.(event);
                  handleKeyDown(event);
                }}
                role="dialog"
                tabIndex={-1}
                className={classNames('slds-modal slds-slide-up-open', getSizeClass(size))}
                aria-modal="true"
                aria-describedby={modalId}
                aria-labelledby={titleId}
                onKeyUp={handleKeyUp}
                onContextMenu={(ev) => {
                  ev.preventDefault();
                  ev.stopPropagation();
                }}
                css={css`
                  ${overrideZIndex ? `z-index: ${overrideZIndex}` : ''}
                `}
              >
                <div data-testid={testId} className={classNames('slds-modal__container', containerClassName)}>
                  <header className={classNames('slds-modal__header', { 'slds-modal__header_empty': !header })}>
                    {/* aria-disabled so a user who tabbed here while an action locks the modal keeps focus */}
                    <button
                      type="button"
                      className="slds-button slds-button_icon slds-modal__close"
                      title="Close"
                      {...ariaDisabledButtonProps(closeDisabled, () => onClose())}
                    >
                      <Icon type="utility" icon="close" className="slds-button__icon slds-button__icon_large" omitContainer />
                      <span className="slds-assistive-text">Close</span>
                    </button>
                    <h2 id={titleId} className="slds-modal__title slds-hyphenate">
                      {header}
                    </h2>
                    {tagline && <div className="slds-m-top_x-small">{tagline}</div>}
                  </header>
                  <div id={modalId} className={classNames('slds-modal__content', className || 'slds-p-around_medium')} css={classStyles}>
                    {children}
                  </div>
                  {footer && (
                    <footer
                      className={classNames('slds-modal__footer', { 'slds-modal__footer_directional': directionalFooter }, footerClassName)}
                    >
                      {footer}
                    </footer>
                  )}
                </div>
              </section>
            </FloatingFocusManager>
          </FloatingOverlay>
        </FloatingPortal>
      </PopoverReturnFocusContext.Provider>
    </PortalProvider>
  );
};

export default Modal;
