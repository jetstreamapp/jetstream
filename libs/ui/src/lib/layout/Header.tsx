import { css, SerializedStyles } from '@emotion/react';
import { DropDownItem, Maybe, UserProfileUi } from '@jetstream/types';
import Avatar from '@salesforce-ux/design-system/assets/images/profile_avatar_96.png';
import { FunctionComponent, MutableRefObject, ReactNode, RefObject, Suspense, useLayoutEffect, useRef, useState } from 'react';
import DropDown from '../form/dropdown/DropDown';
import { PopoverReturnFocusContext } from '../popover/PopoverReturnFocusContext';
import Icon from '../widgets/Icon';

/**
 * Viewport widths (inclusive max-width) at which the header condenses, shared by everything rendered in it so each
 * stage happens at the same width:
 * - `compact`: the wordmark becomes the logo mark and the org switcher narrows
 * - `condensed`: the org cluster drops secondary text (badge labels, group name, "Add Org")
 */
export const HEADER_BREAKPOINTS = { compact: 1280, condensed: 1000 } as const;

/** Visually hides an element at or below `maxWidth` while it stays the accessible name of its control */
export function visuallyHiddenBelow(maxWidth: number): SerializedStyles {
  return css`
    @media (max-width: ${maxWidth}px) {
      position: absolute !important;
      width: 1px;
      height: 1px;
      margin: -1px;
      padding: 0;
      overflow: hidden;
      clip: rect(0 0 0 0);
      border: 0;
      white-space: nowrap;
    }
  `;
}

/** Used until the "More" trigger has rendered once and can be measured */
const MORE_TRIGGER_FALLBACK_WIDTH = 40;

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_ACTIONS: HeaderAction[] = [];

export interface HeaderActionOverflow {
  /** Shown in the "More" menu while the action is collapsed */
  label: string;
  icon: { type: string; icon: string };
  /** Actions collapse in ascending order, so the lowest value is the first to move into "More" */
  collapseOrder: number;
}

export interface HeaderAction {
  id: string;
  content: ReactNode;
  /**
   * Allows the action to collapse into the "More" menu when the header runs out of room. Actions without it are
   * always shown, which is what anything carrying live state (background jobs, update status) should do.
   *
   * The action's first button or link is clicked when it is chosen from "More", so a collapsed popover still opens
   * (anchored to "More") and its keyboard shortcut keeps working because the action stays mounted. While the action
   * renders no button or link (e.g. it hides itself until it is usable) it takes no space and is left out of "More".
   */
  overflow?: HeaderActionOverflow;
}

export interface HeaderProps {
  userProfile: Maybe<UserProfileUi>;
  isReadOnlyUser?: boolean;
  logo: string;
  /** Compact logo mark used on narrow viewports */
  logoIcon?: string;
  /** Applied to the full wordmark only */
  logoCss?: SerializedStyles;
  /**
   * Reserves empty, draggable space in place of the logo - used by the macOS desktop app to clear the window's
   * traffic lights.
   */
  logoPlaceholderWidth?: string;
  orgs?: ReactNode;
  userMenuItems: DropDownItem[];
  actions?: HeaderAction[];
  isEmbeddedApp?: boolean;
  onUserMenuItemSelected: (id: string) => void;
  children?: React.ReactNode;
}

/**
 * The desktop app makes the whole global header a window drag handle (`app-region: drag`). Interactive content
 * opts out with `no-drag`, while the logo and the empty space between groups stay draggable.
 */
const noDragCss = css`
  app-region: no-drag;
`;

export const Header: FunctionComponent<HeaderProps> = ({
  userProfile,
  isReadOnlyUser,
  logo,
  logoIcon,
  logoCss,
  logoPlaceholderWidth,
  orgs,
  actions,
  userMenuItems,
  isEmbeddedApp,
  onUserMenuItemSelected,
  children,
}) => {
  return (
    <header className="slds-global-header_container branding-header slds-no-print">
      <div
        className="slds-global-header slds-grid"
        css={css`
          flex-wrap: nowrap;
        `}
      >
        {/* LOGO */}
        <div
          className="slds-global-header__item"
          css={css`
            flex: none;
            padding: 0 0.25rem;
          `}
        >
          {logoPlaceholderWidth ? (
            <div
              css={css`
                width: ${logoPlaceholderWidth};
              `}
            />
          ) : (
            <HeaderLogo logo={logo} logoIcon={logoIcon} logoCss={logoCss} />
          )}
        </div>
        {/* ORGS */}
        {orgs && !isReadOnlyUser && (
          <Suspense fallback={<div>Loading...</div>}>
            <div
              className="slds-global-header__item"
              css={[
                noDragCss,
                css`
                  flex: 0 1 auto;
                  min-width: 0;
                  padding: 0 0.25rem;
                `,
              ]}
            >
              {orgs}
            </div>
          </Suspense>
        )}
        {/* RIGHT HAND AREA */}
        <HeaderActions
          actions={actions}
          userProfile={userProfile}
          userMenuItems={userMenuItems}
          isEmbeddedApp={isEmbeddedApp}
          onUserMenuItemSelected={onUserMenuItemSelected}
        />
      </div>
      {children}
    </header>
  );
};

const HeaderLogo: FunctionComponent<Pick<HeaderProps, 'logo' | 'logoIcon' | 'logoCss'>> = ({ logo, logoIcon, logoCss }) => {
  const compactMediaQuery = `@media (max-width: ${HEADER_BREAKPOINTS.compact}px)`;
  return (
    <>
      <div
        className="slds-global-header__logo"
        css={[
          css`
            width: 10.7rem;
            background-image: url(${logo});
            ${logoIcon ? `${compactMediaQuery} { display: none; }` : ''}
          `,
          logoCss,
        ]}
      />
      {logoIcon && (
        <div
          className="slds-global-header__logo"
          css={css`
            display: none;
            width: 2rem;
            background-image: url(${logoIcon});
            ${compactMediaQuery} {
              display: block;
            }
          `}
        />
      )}
    </>
  );
};

function findActionElement(actionList: Maybe<HTMLUListElement>, id: string): HTMLElement | undefined {
  return Array.from(actionList?.children ?? []).find(
    (child): child is HTMLElement => child instanceof HTMLElement && child.dataset.headerActionId === id,
  );
}

function findActionTrigger(element: HTMLElement | undefined): HTMLElement | null {
  return element?.querySelector<HTMLElement>('button, a[href]') ?? null;
}

function hasActionTrigger(element: HTMLElement | undefined): boolean {
  return !!findActionTrigger(element);
}

function getOuterWidth(element: HTMLElement): number {
  const { display, marginLeft, marginRight } = getComputedStyle(element);
  // Hidden elements (e.g. an empty action item) take up no space, but their margins would still be reported
  if (display === 'none') {
    return 0;
  }
  return element.getBoundingClientRect().width + (parseFloat(marginLeft) || 0) + (parseFloat(marginRight) || 0);
}

/**
 * Works out which collapsible actions go into "More" so everything left fits the available width. Collapsing only
 * happens once everything no longer fits, and room is reserved for the "More" trigger as soon as one action moves.
 */
export function computeCollapsedActionIds(
  actions: { id: string; width: number; collapseOrder?: number }[],
  fixedWidth: number,
  moreWidth: number,
  availableWidth: number,
): Set<string> {
  const collapsed = new Set<string>();
  let usedWidth = actions.reduce((total, { width }) => total + width, fixedWidth);
  if (usedWidth <= availableWidth) {
    return collapsed;
  }
  usedWidth += moreWidth;
  const collapsible = actions
    .filter((action): action is { id: string; width: number; collapseOrder: number } => action.collapseOrder != null)
    .sort((a, b) => a.collapseOrder - b.collapseOrder);
  for (const { id, width } of collapsible) {
    if (usedWidth <= availableWidth) {
      break;
    }
    collapsed.add(id);
    usedWidth -= width;
  }
  return collapsed;
}

function areSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>) {
  return a.size === b.size && Array.from(a).every((value) => b.has(value));
}

interface HeaderActionsProps {
  actions?: HeaderAction[];
  userProfile: Maybe<UserProfileUi>;
  userMenuItems: DropDownItem[];
  isEmbeddedApp?: boolean;
  onUserMenuItemSelected: (id: string) => void;
}

/**
 * Right side of the header. Actions render inline until they no longer fit, then the collapsible ones move into a
 * "More" menu in their `collapseOrder`.
 *
 * Collapsed actions stay mounted (keyboard shortcuts and popover state survive) but are hidden and stacked on top of
 * the "More" trigger, so a popover opened from the menu or a shortcut is anchored there. Widths are read from the
 * actions wherever they are, because an absolutely positioned item keeps its natural width - so measuring never
 * depends on the current collapsed state and cannot loop.
 */
const HeaderActions: FunctionComponent<HeaderActionsProps> = ({
  actions = EMPTY_ACTIONS,
  userProfile,
  userMenuItems,
  isEmbeddedApp,
  onUserMenuItemSelected,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const actionListRef = useRef<HTMLUListElement>(null);
  const userMenuRef = useRef<HTMLUListElement>(null);
  const moreItemRef = useRef<HTMLLIElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null);
  const moreWidthRef = useRef(MORE_TRIGGER_FALLBACK_WIDTH);
  const [avatarSrc, setAvatarSrc] = useState(userProfile?.picture || Avatar);
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(EMPTY_SET);
  const [minWidth, setMinWidth] = useState(0);
  const previousCollapsedIdsRef = useRef<ReadonlySet<string>>(EMPTY_SET);
  const moreRemovedWhileFocusedRef = useRef(false);

  const collapsedActions = actions.filter(({ id, overflow }) => overflow && collapsedIds.has(id));
  const hasMoreTrigger = collapsedActions.length > 0;

  useLayoutEffect(() => {
    const container = containerRef.current;
    const actionList = actionListRef.current;
    if (!container || !actionList) {
      return;
    }

    const recompute = () => {
      if (moreItemRef.current) {
        moreWidthRef.current = getOuterWidth(moreItemRef.current);
      }
      const actionWidths = actions.map(({ id, overflow }) => {
        const element = findActionElement(actionList, id);
        // An action with nothing to click would be a dead entry in "More", so it is treated as pinned (its width is 0)
        const collapseOrder = hasActionTrigger(element) ? overflow?.collapseOrder : undefined;
        return { id, width: element ? getOuterWidth(element) : 0, collapseOrder };
      });
      const userMenuWidth = userMenuRef.current ? getOuterWidth(userMenuRef.current) : 0;
      const hasCollapsibleActions = actionWidths.some(({ collapseOrder }) => collapseOrder != null);
      const pinnedWidth =
        actionWidths.filter(({ collapseOrder }) => collapseOrder == null).reduce((total, { width }) => total + width, 0) + userMenuWidth;

      const { paddingLeft, paddingRight } = getComputedStyle(container);
      const horizontalPadding = (parseFloat(paddingLeft) || 0) + (parseFloat(paddingRight) || 0);
      const availableWidth = container.clientWidth - horizontalPadding;

      const nextCollapsedIds = computeCollapsedActionIds(actionWidths, userMenuWidth, moreWidthRef.current, availableWidth);
      setCollapsedIds((prior) => (areSetsEqual(prior, nextCollapsedIds) ? prior : nextCollapsedIds));
      // Once everything collapsible is in "More", the org switcher gives up space instead of the pinned actions
      setMinWidth(Math.ceil(pinnedWidth + (hasCollapsibleActions ? moreWidthRef.current : 0) + horizontalPadding));
    };

    const resizeObserver = new ResizeObserver(recompute);
    resizeObserver.observe(container);
    // Actions change size on their own (a job count badge, the desktop update status), which can change what fits
    Array.from(actionList.children).forEach((child) => resizeObserver.observe(child));
    if (userMenuRef.current) {
      resizeObserver.observe(userMenuRef.current);
    }
    // "More" only mounts once something collapses, so this re-runs then to measure its real width
    if (moreItemRef.current) {
      resizeObserver.observe(moreItemRef.current);
    }
    recompute();
    return () => resizeObserver.disconnect();
  }, [actions, hasMoreTrigger]);

  // Resizing or zooming can hide the focused action or remove "More" while a keyboard user is on it, so focus moves
  // to wherever the action now lives instead of falling back to the page
  useLayoutEffect(() => {
    const actionList = actionListRef.current;
    const previousCollapsedIds = previousCollapsedIdsRef.current;
    previousCollapsedIdsRef.current = collapsedIds;

    if (moreRemovedWhileFocusedRef.current) {
      moreRemovedWhileFocusedRef.current = false;
      const restoredTrigger = actions
        .filter(({ id }) => previousCollapsedIds.has(id) && !collapsedIds.has(id))
        .map(({ id }) => findActionTrigger(findActionElement(actionList, id)))
        .findLast((trigger) => !!trigger);
      restoredTrigger?.focus();
      return;
    }

    const { activeElement } = document;
    if (!actionList || !(activeElement instanceof HTMLElement) || !actionList.contains(activeElement)) {
      return;
    }
    const focusedActionId = activeElement.closest<HTMLElement>('[data-header-action-id]')?.dataset.headerActionId;
    if (focusedActionId && collapsedIds.has(focusedActionId)) {
      moreTriggerRef.current?.focus();
    }
  }, [actions, collapsedIds]);

  const overflowMenuItems: DropDownItem[] = collapsedActions.map(({ id, overflow }) => ({
    id,
    value: overflow?.label,
    icon: overflow?.icon,
  }));

  function handleOverflowSelection(id: string) {
    const trigger = findActionElement(actionListRef.current, id)?.querySelector<HTMLElement>('button, a[href]');
    if (!trigger || (trigger instanceof HTMLButtonElement && trigger.disabled)) {
      return;
    }
    trigger.click();
  }

  return (
    <div
      ref={containerRef}
      className="slds-global-header__item"
      css={css`
        display: flex;
        flex: 1 1 0;
        justify-content: flex-end;
        align-items: center;
        min-width: ${minWidth}px;
        /* Always leaves a draggable gap for the desktop window, even once the org switcher has shrunk */
        padding: 0 0.25rem 0 1.5rem;
      `}
    >
      <ul
        ref={actionListRef}
        className="slds-global-actions"
        css={[
          noDragCss,
          css`
            position: relative;
            flex-wrap: nowrap;
          `,
        ]}
      >
        {actions.map(({ id, content }) => {
          const isCollapsed = collapsedIds.has(id);
          return (
            <li
              key={id}
              data-header-action-id={id}
              className="slds-global-actions__item"
              css={[
                // An action that renders nothing must not leave its item spacing behind
                css`
                  &:empty {
                    display: none;
                  }
                `,
                isCollapsed &&
                  css`
                    position: absolute;
                    top: 0;
                    right: 0;
                    visibility: hidden;
                    pointer-events: none;
                  `,
              ]}
            >
              {/* A collapsed action's trigger is hidden, so its popover hands focus back to "More" instead */}
              <PopoverReturnFocusContext.Provider value={isCollapsed ? moreTriggerRef : null}>{content}</PopoverReturnFocusContext.Provider>
            </li>
          );
        })}
        {hasMoreTrigger && (
          <HeaderOverflowMenu
            itemRef={moreItemRef}
            triggerRef={moreTriggerRef}
            removedWhileFocusedRef={moreRemovedWhileFocusedRef}
            items={overflowMenuItems}
            onSelected={handleOverflowSelection}
          />
        )}
      </ul>
      {!isEmbeddedApp && (
        <ul ref={userMenuRef} className="slds-global-actions" css={noDragCss}>
          <li
            className="slds-global-actions__item"
            css={css`
              padding: 0 0.25rem;
            `}
          >
            <div className="slds-dropdown-trigger slds-dropdown-trigger_click">
              <DropDown
                buttonClassName="slds-button slds-global-actions__avatar slds-global-actions__item-action"
                buttonContent={
                  <span className="slds-avatar slds-avatar_circle slds-avatar_medium">
                    <img width={32} height={32} alt="Avatar" src={avatarSrc} onError={(_err) => setAvatarSrc(Avatar)} />
                  </span>
                }
                position="right"
                actionText={userProfile?.email ? `Signed in as ${userProfile.email}` : 'view user options'}
                items={userMenuItems}
                onSelected={onUserMenuItemSelected}
              />
            </div>
          </li>
        </ul>
      )}
    </div>
  );
};

interface HeaderOverflowMenuProps {
  itemRef: RefObject<HTMLLIElement | null>;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
  /** Set when "More" unmounts while it holds focus, so the header can move focus to a restored action */
  removedWhileFocusedRef: MutableRefObject<boolean>;
  items: DropDownItem[];
  onSelected: (id: string) => void;
}

const HeaderOverflowMenu: FunctionComponent<HeaderOverflowMenuProps> = ({
  itemRef,
  triggerRef,
  removedWhileFocusedRef,
  items,
  onSelected,
}) => {
  useLayoutEffect(() => {
    const item = itemRef.current;
    // Layout cleanups run before the item leaves the DOM, the last point at which it can tell whether it held focus
    return () => {
      if (item?.contains(document.activeElement)) {
        removedWhileFocusedRef.current = true;
      }
    };
  }, [itemRef, removedWhileFocusedRef]);

  return (
    <li ref={itemRef} className="slds-global-actions__item">
      <DropDown
        position="right"
        buttonClassName="slds-button slds-button_icon slds-button_icon-container slds-button_icon-small slds-global-actions__item-action"
        buttonContent={<Icon type="utility" icon="threedots" className="slds-button__icon slds-global-header__icon" omitContainer />}
        actionText="More actions"
        description="More actions"
        triggerRef={triggerRef}
        items={items}
        onSelected={onSelected}
      />
    </li>
  );
};

export default Header;
