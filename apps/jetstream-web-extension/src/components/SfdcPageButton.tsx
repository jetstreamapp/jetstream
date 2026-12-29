import { css } from '@emotion/react';
import { getUserAbility } from '@jetstream/acl';
import { logger } from '@jetstream/shared/client-logger';
import type { SalesforceOrgUi } from '@jetstream/types';
import { OutsideClickHandler } from '@jetstream/ui';
import { DEFAULT_PROFILE, fromAppState } from '@jetstream/ui/app-state';
import { useAtomValue, useSetAtom } from 'jotai';
import { useEffect, useMemo, useRef, useState } from 'react';
import { chromeStorageOptions, chromeSyncStorage, UserProfileState } from '../utils/extension.store';
import { getMyDomainHostForPage, initializeOrgForHost, sendMessage, setPageSessionBinding } from '../utils/web-extension.utils';
import JetstreamIcon from './icons/JetstreamIcon';
import { ConfirmAccount, PageToolsMenu } from './SalesforcePageTools';

interface PageSession {
  host: string;
  sessionBinding: string;
  needsConfirmation: boolean;
  org: SalesforceOrgUi;
}

const FOCUSABLE_SELECTOR = 'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

type PageSessionState = { status: 'loading' } | { status: 'unavailable'; message: string } | { status: 'ready'; session: PageSession };

/**
 * The launcher and tools menu shown inline on Salesforce pages. The service worker serves this page only the API session
 * of the My Domain host the page's own URL maps to, and app tabs opened from the menu are bound to that session.
 */
export function SfdcPageButton() {
  const { enabled } = useAtomValue(chromeStorageOptions);
  const { authTokens, buttonPosition } = useAtomValue(chromeSyncStorage);
  const userProfile = useAtomValue(UserProfileState);
  // Pages without a My Domain mapping (e.g. Visualforce) have no verifiable session
  const [isSalesforcePage] = useState(
    () =>
      window.self === window.top &&
      !!document.querySelector('body.sfdcBody, body.ApexCSIPage, #auraLoadingBox') &&
      !!getMyDomainHostForPage(location.hostname),
  );
  const [pageSessionState, setPageSessionState] = useState<PageSessionState>({ status: 'loading' });
  // Incrementing re-runs the session lookup (Retry)
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [isOpen, setIsOpen] = useState(false);
  const [sourcePath, setSourcePath] = useState(() => location.pathname);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreFocusToTriggerRef = useRef(false);
  // OutsideClickHandler closes the panel on the mouseup of a click on the trigger itself, so a plain
  // toggle would reopen it on the click that follows - remember whether it was open at pointerdown
  const wasOpenAtPointerDownRef = useRef(false);

  const setSelectedOrgId = useSetAtom(fromAppState.selectedOrgIdState);
  const setSalesforceOrgs = useSetAtom(fromAppState.salesforceOrgsState);

  // A missing profile means no restrictions are known, which is full access, not an ability with no rules.
  const ability = useMemo(() => getUserAbility({ user: userProfile ?? DEFAULT_PROFILE, isBrowserExtension: true }), [userProfile]);
  const isLoggedIn = !!authTokens?.loggedIn;

  useEffect(() => {
    sendMessage({ message: 'VERIFY_AUTH' }).catch((err) => logger.error('Error logging in', err));
  }, []);

  useEffect(() => {
    if (!isSalesforcePage || !enabled || !isLoggedIn) {
      return;
    }
    let active = true;
    (async () => {
      const session = await sendMessage({ message: 'GET_PAGE_SESSION' });
      if (!session) {
        if (active) {
          setPageSessionState({ status: 'unavailable', message: getMissingSessionMessage() });
        }
        return;
      }
      const org = await initializeOrgForHost(session.host);
      if (active) {
        setPageSessionBinding(session.sessionBinding);
        setSalesforceOrgs([org]);
        setSelectedOrgId(org.uniqueId);
        setPageSessionState({ status: 'ready', session: { ...session, org } });
      }
    })().catch((ex) => {
      logger.warn('Unable to initialize Jetstream for this Salesforce page', ex);
      if (active) {
        setPageSessionState({
          status: 'unavailable',
          message: ex instanceof Error && ex.message ? ex.message : 'Jetstream was unable to connect to this Salesforce org.',
        });
      }
    });
    return () => {
      active = false;
    };
  }, [isSalesforcePage, enabled, isLoggedIn, loadAttempt, setSalesforceOrgs, setSelectedOrgId]);

  // Lightning navigates without reloading, so keep the current record and object in sync with the address bar
  useEffect(() => {
    const pollInterval = setInterval(() => setSourcePath(location.pathname), 500);
    return () => clearInterval(pollInterval);
  }, []);

  // Listens on window so the quick view's document-level stopImmediatePropagation takes precedence
  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // Only focus that is about to be orphaned with the panel is handed back to the trigger. This
        // runs on a Salesforce page: a close from an outside click, or Escape pressed from a Salesforce
        // field, must leave focus in the page control the user is working in.
        restoreFocusToTriggerRef.current = !!panelRef.current?.contains(document.activeElement);
        setIsOpen(false);
      }
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, []);

  // The panel swaps its whole content as the session loads, fails or is confirmed. Land on the first control of what
  // is shown now (or the panel itself while there is none), unless a control inside already holds focus or the user
  // is working in the Salesforce page.
  const wasOpenRef = useRef(false);
  useEffect(() => {
    const panel = panelRef.current;
    const { activeElement } = document;
    if (isOpen && panel) {
      const isControlFocused = panel !== activeElement && panel.contains(activeElement);
      const isFocusUnclaimed = !activeElement || activeElement === document.body || activeElement === panel;
      if (!isControlFocused && (!wasOpenRef.current || isFocusUnclaimed)) {
        (panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ?? panel).focus();
      }
    } else if (restoreFocusToTriggerRef.current) {
      triggerRef.current?.focus();
    }
    restoreFocusToTriggerRef.current = false;
    wasOpenRef.current = isOpen;
  }, [isOpen, pageSessionState]);

  function handleRetry() {
    setPageSessionState({ status: 'loading' });
    setLoadAttempt((attempt) => attempt + 1);
  }

  // A sign-in or Login As in another tab replaces the shared API session, so reload it if it changed since this page loaded
  function handleOpen() {
    setIsOpen(true);
    if (pageSessionState.status !== 'ready') {
      return;
    }
    const { sessionBinding } = pageSessionState.session;
    sendMessage({ message: 'GET_PAGE_SESSION' })
      .then((currentSession) => {
        if (currentSession?.sessionBinding !== sessionBinding) {
          handleRetry();
        }
      })
      .catch((ex) => logger.warn('Unable to check the Salesforce session for this page', ex));
  }

  function handleTriggerClick() {
    if (isOpen || wasOpenAtPointerDownRef.current) {
      wasOpenAtPointerDownRef.current = false;
      setIsOpen(false);
      return;
    }
    handleOpen();
  }

  async function handleConfirmAccount() {
    if (pageSessionState.status !== 'ready') {
      return;
    }
    const { session } = pageSessionState;
    try {
      await sendMessage({ message: 'CONFIRM_PAGE_SESSION', data: { sessionBinding: session.sessionBinding } });
      setPageSessionState({ status: 'ready', session: { ...session, needsConfirmation: false } });
    } catch (ex) {
      logger.warn('Unable to confirm the Salesforce account', ex);
      setPageSessionState({
        status: 'unavailable',
        message: 'Your Salesforce session changed since this page loaded. Retry to use the current session.',
      });
    }
  }

  // The launcher stays visible when the session can't be used, so the menu can explain why instead of the button vanishing
  if (!isSalesforcePage || !enabled || !isLoggedIn) {
    return null;
  }

  return (
    <>
      <button
        ref={triggerRef}
        data-testid="jetstream-ext-page-button"
        css={css`
          z-index: 1000;
          display: block;
          position: fixed;
          vertical-align: middle;
          top: clamp(1px, ${buttonPosition.position}px, 100vh);
          ${buttonPosition.location}: ${isOpen ? '0px' : '-5px'};
          /* Hidden from the pointer while the panel is open (the panel covers it; a large or low button
             would otherwise show beside the panel). It stays focusable: :focus-visible reveals it. */
          opacity: ${isOpen ? '0' : `${buttonPosition.opacity}`};
          pointer-events: ${isOpen ? 'none' : 'auto'};
          width: ${buttonPosition.inactiveSize}px;
          transition: transform 0.3s ease;
          transform-origin: top ${buttonPosition.location};

          background: none;
          border: none;
          padding: 0;
          margin: 0;
          cursor: pointer;
          outline: none;
          text-align: center;

          .jetstream-icon-tile {
            transition: fill 0.3s ease;
          }

          &:hover {
            opacity: 1;
            ${buttonPosition.location}: 0px;
            transform: scale(${buttonPosition.activeScale});

            .jetstream-icon-tile {
              fill: #0d9488;
            }
          }
          /* Keyboard focus shows a ring and brings the (dimmed, half off-screen) trigger fully into view,
             like hover; programmatic focus on panel close keeps the quiet look */
          &:focus-visible {
            opacity: 1;
            ${buttonPosition.location}: 0px;
            transform: scale(${buttonPosition.activeScale});
            outline: 2px solid #0176d3;
            outline-offset: 2px;
          }
        `}
        aria-label="Open Jetstream tools"
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        onPointerDown={() => {
          wasOpenAtPointerDownRef.current = isOpen;
        }}
        onKeyDown={() => {
          // A pointer press that never became a click (drag off) must not turn the next Enter into a close
          wasOpenAtPointerDownRef.current = false;
        }}
        onClick={handleTriggerClick}
      >
        <JetstreamIcon />
      </button>
      {isOpen && (
        <OutsideClickHandler
          css={css`
            z-index: 1000;
            display: block;
            position: fixed;
            top: clamp(1px, ${buttonPosition.position - 50}px, calc(100vh - 500px));
            ${buttonPosition.location}: 0;
            width: 375px;
            max-width: 100vw;
            border-radius: var(--lwc-borderRadiusMedium, 0.25rem);
            min-height: 2rem;
            background-color: var(
              --slds-g-color-surface-container-1,
              var(--slds-g-color-neutral-base-100, var(--lwc-colorBackgroundAlt, rgb(255, 255, 255)))
            );
            box-shadow: var(--slds-g-shadow-2, 0 2px 3px 0 rgba(0, 0, 0, 0.16));
            border: var(--lwc-borderWidthThin, 1px) solid
              var(--slds-g-color-border-1, var(--slds-g-color-border-base-1, var(--lwc-colorBorder, rgb(229, 229, 229))));
          `}
          onOutsideClick={() => setIsOpen(false)}
        >
          <div
            ref={panelRef}
            role="dialog"
            aria-label="Jetstream"
            tabIndex={-1}
            css={css`
              outline: none;
            `}
          >
            {pageSessionState.status === 'loading' && <p className="slds-p-around_small">Loading Salesforce account…</p>}
            {pageSessionState.status === 'unavailable' && (
              <PageSessionUnavailable message={pageSessionState.message} onRetry={handleRetry} />
            )}
            {pageSessionState.status === 'ready' &&
              (pageSessionState.session.needsConfirmation ? (
                <ConfirmAccount
                  username={pageSessionState.session.org.username}
                  sfHost={pageSessionState.session.host}
                  onConfirm={handleConfirmAccount}
                />
              ) : (
                <PageToolsMenu
                  org={pageSessionState.session.org}
                  sfHost={pageSessionState.session.host}
                  sourcePath={sourcePath}
                  ability={ability}
                />
              ))}
          </div>
        </OutsideClickHandler>
      )}
    </>
  );
}

function getMissingSessionMessage() {
  const myDomainHost = getMyDomainHostForPage(location.hostname);
  return `Jetstream couldn't find a Salesforce session for ${myDomainHost ?? 'this org'}. Sign in to Salesforce again, or open a page on your org's My Domain, then retry.`;
}

function PageSessionUnavailable({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="slds-p-around_small" data-testid="jetstream-ext-page-session-unavailable">
      <p role="alert" className="slds-m-bottom_small">
        {message}
      </p>
      <button className="slds-button slds-button_neutral" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}
