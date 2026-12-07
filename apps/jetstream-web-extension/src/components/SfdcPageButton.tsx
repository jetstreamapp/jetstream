import { css } from '@emotion/react';
import { getUserAbility } from '@jetstream/acl';
import { logger } from '@jetstream/shared/client-logger';
import type { SalesforceOrgUi } from '@jetstream/types';
import { OutsideClickHandler } from '@jetstream/ui';
import { DEFAULT_PROFILE, fromAppState } from '@jetstream/ui/app-state';
import { useAtomValue, useSetAtom } from 'jotai';
import { useEffect, useMemo, useState } from 'react';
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
  const [pageSession, setPageSession] = useState<PageSession | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [sourcePath, setSourcePath] = useState(() => location.pathname);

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
        return;
      }
      const org = await initializeOrgForHost(session.host);
      if (active) {
        setPageSessionBinding(session.sessionBinding);
        setSalesforceOrgs([org]);
        setSelectedOrgId(org.uniqueId);
        setPageSession({ ...session, org });
      }
    })().catch((ex) => logger.warn('Unable to initialize Jetstream for this Salesforce page', ex));
    return () => {
      active = false;
    };
  }, [isSalesforcePage, enabled, isLoggedIn, setSalesforceOrgs, setSelectedOrgId]);

  // Lightning navigates without reloading, so keep the current record and object in sync with the address bar
  useEffect(() => {
    const pollInterval = setInterval(() => setSourcePath(location.pathname), 500);
    return () => clearInterval(pollInterval);
  }, []);

  // Quick view takes precedence via stopImmediatePropagation
  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
      }
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, []);

  async function handleConfirmAccount() {
    if (!pageSession) {
      return;
    }
    try {
      await sendMessage({ message: 'CONFIRM_PAGE_SESSION', data: { sessionBinding: pageSession.sessionBinding } });
      setPageSession({ ...pageSession, needsConfirmation: false });
    } catch (ex) {
      logger.warn('Unable to confirm the Salesforce account', ex);
      // The session changed since the page loaded; a reload picks up the new one
      setPageSession(null);
      setIsOpen(false);
    }
  }

  if (!isSalesforcePage || !enabled || !isLoggedIn || !pageSession) {
    return null;
  }

  const { host, org, needsConfirmation } = pageSession;

  return (
    <>
      <button
        data-testid="jetstream-ext-page-button"
        css={css`
          z-index: 1000;
          display: ${isOpen ? 'none' : 'block'};
          position: fixed;
          vertical-align: middle;
          top: clamp(1px, ${buttonPosition.position}px, 100vh);
          ${buttonPosition.location}: -5px;
          opacity: ${buttonPosition.opacity};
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
        `}
        aria-label="Open Jetstream tools"
        aria-expanded={isOpen}
        onClick={() => setIsOpen(true)}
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
          {needsConfirmation ? (
            <ConfirmAccount username={org.username} sfHost={host} onConfirm={handleConfirmAccount} />
          ) : (
            <PageToolsMenu org={org} sfHost={host} sourcePath={sourcePath} ability={ability} />
          )}
        </OutsideClickHandler>
      )}
    </>
  );
}
