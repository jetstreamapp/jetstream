// FIXME: we should try to minimize the dependencies in the web extension - this pulls in chevrotain and a bunch of other stuff
// Maybe we can split some code into multiple libraries?
/* eslint-disable no-restricted-globals */
import { css } from '@emotion/react';
import { canAccessTool, canPerformOperation, getUserAbility } from '@jetstream/acl';
import { logger } from '@jetstream/shared/client-logger';
import { APP_ROUTES, isPathAllowedByAccessProfile } from '@jetstream/shared/ui-router';
import type { Maybe, SalesforceOrgUi } from '@jetstream/types';
import { Grid, GridCol, OutsideClickHandler, Tabs } from '@jetstream/ui';
import { DEFAULT_PROFILE, fromAppState } from '@jetstream/ui/app-state';
import { useAtomValue, useSetAtom } from 'jotai';
import { useEffect, useMemo, useRef, useState } from 'react';
import browser from 'webextension-polyfill';
import { useResolvedColorScheme } from '../hooks/useResolvedColorScheme';
import '../sfdc-styles-shim.css';
import { chromeStorageOptions, chromeSyncStorage, UserProfileState } from '../utils/extension.store';
import { getRecordPageObject, getRecordPageRecordId, sendMessage } from '../utils/web-extension.utils';
import JetstreamIcon from './icons/JetstreamIcon';
import JetstreamLogo from './icons/JetstreamLogo';
import { JetstreamLogoInverse } from './icons/JetstreamLogoInverse';
import { SfdcPageButtonOrgInfo } from './SfdcPageButtonOrgInfo';
import { SfdcPageButtonRecordSearch } from './SfdcPageButtonRecordSearch';
import { SfdcPageButtonUserSearch } from './SfdcPageButtonUserSearch';
import { SfdcPageRecordQuickViewButton } from './SfdcPageRecordQuickView';
interface PageLink {
  link: string;
  label: string;
  includeCurrentRecord?: boolean;
}

const PAGE_LINKS: PageLink[] = [
  {
    link: APP_ROUTES.QUERY.ROUTE,
    label: 'Query Records',
    includeCurrentRecord: true,
  },
  {
    link: APP_ROUTES.LOAD.ROUTE,
    label: 'Load Records',
    includeCurrentRecord: true,
  },
  {
    link: APP_ROUTES.AUTOMATION_CONTROL.ROUTE,
    label: 'Automation Control',
  },
  {
    link: APP_ROUTES.PERMISSION_MANAGER.ROUTE,
    label: 'Manage Permissions',
  },
  {
    link: APP_ROUTES.DEPLOY_METADATA.ROUTE,
    label: 'Deploy and View Metadata',
  },
  {
    link: APP_ROUTES.DEBUG_LOG_VIEWER.ROUTE,
    label: 'Debug Logs & Analyzer',
  },
  {
    link: APP_ROUTES.ANON_APEX.ROUTE,
    label: 'Anonymous Apex',
  },
  {
    link: APP_ROUTES.APEX_TESTS.ROUTE,
    label: 'Apex Test Runner',
  },
];

const ItemColStyles = css`
  padding-right: var(--lwc-spacingSmall, 0.75rem);
  padding-left: var(--lwc-spacingSmall, 0.75rem);
  margin-bottom: var(--lwc-spacingXSmall, 0.5rem);
  flex: 1 1 auto;
`;

const HorizontalRule = () => {
  return (
    <hr
      className="slds-m-vertical_medium"
      css={css`
        margin-top: 0.5rem;
        margin-bottom: 1rem;
        display: block;
        border: 0;
        border-top: 1px solid var(--slds-g-color-border-1, rgb(229, 229, 229));
        height: 1px;
        clear: both;
        padding: 0;
        box-sizing: content-box;
        width: 100%;
      `}
    />
  );
};

function getActionLink(sfHost: string, pageLink: PageLink, objectName?: Maybe<string>, recordId?: Maybe<string>) {
  const searchParams = new URLSearchParams({ host: sfHost, url: pageLink.link });

  if (pageLink.includeCurrentRecord && objectName) {
    const targetParams = new URLSearchParams({ objectName });
    if (recordId) {
      targetParams.set('recordId', recordId);
    }
    searchParams.set('url', `${pageLink.link}?${targetParams.toString()}`);
  }
  return `${browser.runtime.getURL('app.html')}?${searchParams.toString()}`;
}

export function SfdcPageButton() {
  const options = useAtomValue(chromeStorageOptions);
  const { authTokens, buttonPosition } = useAtomValue(chromeSyncStorage);
  const userProfile = useAtomValue(UserProfileState);
  const resolvedScheme = useResolvedColorScheme();
  const [isOnSalesforcePage] = useState(
    () => !!document.querySelector('body.sfdcBody, body.ApexCSIPage, #auraLoadingBox') || location.host.endsWith('.visualforce.com'),
  );

  const [sfHost, setSfHost] = useState<Maybe<string>>(null);
  const [isOpen, setIsOpen] = useState(false);
  // OutsideClickHandler closes the panel on the mouseup of a click on the trigger itself, so a plain
  // toggle would reopen it on the click that follows — remember whether it was open at pointerdown
  const wasOpenAtPointerDownRef = useRef(false);
  const [recordId, setRecordId] = useState(() => getRecordPageRecordId(location.pathname));
  const [objectName, setObjectName] = useState(() => getRecordPageObject(location.pathname));
  const [org, setOrg] = useState<SalesforceOrgUi | null>(null);

  const setSelectedOrgId = useSetAtom(fromAppState.selectedOrgIdState);
  const setSalesforceOrgs = useSetAtom(fromAppState.salesforceOrgsState);

  // This runs on Salesforce pages outside of the Jetstream app state, so the ability is built from the profile in extension storage.
  // A missing profile means no restrictions are known, which is full access, not an ability with no rules.
  const ability = useMemo(() => getUserAbility({ user: userProfile ?? DEFAULT_PROFILE, isBrowserExtension: true }), [userProfile]);
  const canWriteRecords = canPerformOperation(ability, 'records.write');
  // Viewing and searching records is part of the Query tool, matching the web app where record and user search follow it
  const canQueryRecords = canAccessTool(ability, 'query');
  const pageLinks = useMemo(
    () => PAGE_LINKS.filter(({ link }) => isPathAllowedByAccessProfile(link, (tool) => canAccessTool(ability, tool))),
    [ability],
  );

  useEffect(() => {
    try {
      sendMessage({ message: 'VERIFY_AUTH' }).catch((err) => {
        logger.error('Error logging in', err);
      });
    } catch (err) {
      logger.error(err);
    }
  }, []);

  // Listen for URL changes in Salesforce SPA navigation
  useEffect(() => {
    const handleUrlChange = () => {
      setRecordId(getRecordPageRecordId(location.pathname));
      setObjectName(getRecordPageObject(location.pathname));
    };

    // Salesforce Lightning uses its own navigation - listen for URL changes via polling as fallback
    // Check every 500ms
    let lastPathname = location.pathname;
    const pollInterval = setInterval(() => {
      if (lastPathname !== location.pathname) {
        lastPathname = location.pathname;
        handleUrlChange();
      }
    }, 500);

    return () => {
      clearInterval(pollInterval);
    };
  }, []);

  useEffect(() => {
    if (isOnSalesforcePage) {
      sendMessage({
        message: 'GET_SF_HOST',
        data: { url: location.href },
      })
        .then((salesforceHost) => {
          setSfHost(salesforceHost);
          (async () => {
            try {
              if (salesforceHost) {
                const sessionInfo = await sendMessage({
                  message: 'GET_SESSION',
                  data: { salesforceHost },
                });
                logger.log('sessionInfo', sessionInfo);
                if (sessionInfo) {
                  const { org } = await sendMessage({
                    message: 'INIT_ORG',
                    data: { sessionInfo },
                  });
                  setOrg(org);
                  setSalesforceOrgs([org]);
                  setSelectedOrgId(org.uniqueId);
                }
              }
            } catch (ex) {
              logger.error('Error initializing org', ex);
            }
          })();
        })
        .catch((err) => {
          logger.log(err);
        });
    }
  }, [isOnSalesforcePage, setSalesforceOrgs, setSelectedOrgId]);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLElement>(null);
  const restoreFocusToTriggerRef = useRef(false);

  // Close panel on escape key (quick view takes precedence via stopImmediatePropagation)
  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && isOpen) {
        // Only focus that is about to be orphaned with the panel is handed back to the trigger. This
        // runs on a Salesforce page: a close from an outside click, or Escape pressed from a Salesforce
        // field, must leave focus in the page control the user is working in.
        const { activeElement } = document;
        restoreFocusToTriggerRef.current = !!panelRef.current?.contains(activeElement) || !!footerRef.current?.contains(activeElement);
        setIsOpen(false);
      }
    };

    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [isOpen]);

  // Dialog focus management: land on the panel's first control when it opens, unless a control inside
  // already took focus as it mounted (the record id input autofocuses so an id can be typed or pasted
  // straight after opening). The trigger stays mounted while open so it can take focus back when
  // Escape closes the panel from inside.
  useEffect(() => {
    if (isOpen) {
      if (!panelRef.current?.contains(document.activeElement)) {
        panelRef.current?.querySelector<HTMLElement>('button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])')?.focus();
      }
    } else if (restoreFocusToTriggerRef.current) {
      triggerRef.current?.focus();
    }
    restoreFocusToTriggerRef.current = false;
  }, [isOpen]);

  if (!options.enabled || !authTokens?.loggedIn) {
    return null;
  }

  // don't show the button in iframes
  if (window.self !== window.top) {
    return null;
  }

  if (!isOnSalesforcePage || !sfHost || !org) {
    return null;
  }

  return (
    <>
      <button
        ref={triggerRef}
        data-testid="jetstream-ext-page-button"
        aria-label="Open Jetstream"
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        css={css`
          z-index: 1000;
          display: block;
          position: fixed;
          vertical-align: middle;
          pointer: cursor;
          top: clamp(1px, ${buttonPosition.position}px, 100vh);
          ${buttonPosition.location}: ${isOpen ? '0px' : '-5px'};
          /* Hidden from the pointer while the panel is open (the panel covers it; a large or low button
             would otherwise show beside the panel). It stays focusable: :focus-visible reveals it. */
          opacity: ${isOpen ? '0' : `${buttonPosition.opacity}`};
          pointer-events: ${isOpen ? 'none' : 'auto'};
          width: ${buttonPosition.inactiveSize}px;
          transition: transform 0.3s ease;
          transform: ${isOpen ? `scale(${buttonPosition.activeScale})` : 'scale(1)'};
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
        onPointerDown={() => {
          wasOpenAtPointerDownRef.current = isOpen;
        }}
        onKeyDown={() => {
          // A pointer press that never became a click (drag off) must not turn the next Enter into a close
          wasOpenAtPointerDownRef.current = false;
        }}
        onClick={() => {
          if (wasOpenAtPointerDownRef.current) {
            wasOpenAtPointerDownRef.current = false;
            setIsOpen(false);
            return;
          }
          setIsOpen((open) => !open);
        }}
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
            width: 300px;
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
            data-testid="jetstream-ext-popup-body"
            className="slds-popover__body slds-is-relative"
            css={css`
              position: relative;
              word-wrap: break-word;
            `}
          >
            {/* Manual activation: User Search focuses its input when it mounts, so selecting tabs as the arrows
                pass would pull focus out of the tab list on the way to Quick Links */}
            <Tabs
              activationMode="manual"
              tabs={[
                {
                  id: 'actions',
                  title: 'Actions',
                  content: (
                    <Grid
                      vertical
                      gutters
                      css={css`
                        margin-right: calc(-1 * var(--lwc-spacingSmall, 0.75rem));
                        margin-left: calc(-1 * var(--lwc-spacingSmall, 0.75rem));
                        flex-direction: column;
                        display: flex;
                      `}
                    >
                      {pageLinks.map((item) => (
                        <GridCol key={item.link} className="slds-m-bottom_x-small" css={ItemColStyles}>
                          <a
                            href={getActionLink(sfHost, item, objectName, recordId)}
                            className="slds-button slds-button_neutral slds-button_stretch"
                            target="_blank"
                            rel="noreferrer"
                          >
                            {item.label}
                          </a>
                        </GridCol>
                      ))}

                      <HorizontalRule />

                      {recordId && (
                        <>
                          {canQueryRecords && objectName && (
                            <GridCol className="slds-m-bottom_x-small" css={ItemColStyles}>
                              <SfdcPageRecordQuickViewButton sfHost={sfHost} recordId={recordId} sobject={objectName} />
                            </GridCol>
                          )}
                          {canQueryRecords && (
                            <GridCol className="slds-m-bottom_x-small" css={ItemColStyles}>
                              <a
                                href={`${browser.runtime.getURL('app.html')}?host=${sfHost}&action=VIEW_RECORD&actionValue=${recordId}`}
                                className="slds-button slds-button_neutral slds-button_stretch"
                                target="_blank"
                                rel="noreferrer"
                              >
                                View Current Record
                              </a>
                            </GridCol>
                          )}
                          {canWriteRecords && (
                            <GridCol className="slds-m-bottom_x-small" css={ItemColStyles}>
                              <a
                                href={`${browser.runtime.getURL('app.html')}?host=${sfHost}&action=EDIT_RECORD&actionValue=${recordId}`}
                                className="slds-button slds-button_neutral slds-button_stretch"
                                target="_blank"
                                rel="noreferrer"
                              >
                                Edit Current Record
                              </a>
                            </GridCol>
                          )}
                        </>
                      )}

                      {canWriteRecords && objectName && (
                        <GridCol className="slds-m-bottom_x-small" css={ItemColStyles}>
                          <a
                            href={`${browser.runtime.getURL('app.html')}?host=${sfHost}&action=CREATE_RECORD&actionValue=${objectName}`}
                            className="slds-button slds-button_neutral slds-button_stretch"
                            target="_blank"
                            rel="noreferrer"
                          >
                            Create New Record
                          </a>
                        </GridCol>
                      )}

                      {canQueryRecords && (
                        <GridCol className="slds-m-bottom_x-small" css={ItemColStyles}>
                          <SfdcPageButtonRecordSearch sfHost={sfHost} canEditRecords={canWriteRecords} />
                        </GridCol>
                      )}
                    </Grid>
                  ),
                },
                ...(canQueryRecords
                  ? [
                      {
                        id: 'user-search',
                        title: 'User Search',
                        content: <SfdcPageButtonUserSearch sfHost={sfHost} />,
                      },
                    ]
                  : []),
                {
                  id: 'quick-links',
                  title: 'Quick Links',
                  content: <SfdcPageButtonOrgInfo org={org} />,
                },
              ]}
            />
          </div>
          <footer ref={footerRef} className="slds-popover__footer">
            <div className="slds-grid slds-grid_align-center slds-grid_vertical-align-center">
              <a
                aria-label="Open Jetstream in a new tab"
                href={`${browser.runtime.getURL('app.html')}?host=${sfHost}`}
                css={css`
                  width: 175px;
                  margin-bottom: 0;
                  cursor: pointer;
                  color: var(--slds-g-color-brand-base-40, var(--lwc-brandTextLink, rgba(11, 92, 171, 1)));
                  text-decoration: none;
                  transition: color 0.1s linear;
                  background-color: transparent;
                `}
                target="_blank"
                rel="noreferrer"
              >
                {resolvedScheme === 'dark' ? <JetstreamLogoInverse /> : <JetstreamLogo />}
              </a>
            </div>
          </footer>
        </OutsideClickHandler>
      )}
    </>
  );
}
