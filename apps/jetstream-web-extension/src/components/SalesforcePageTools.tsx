// FIXME: we should try to minimize the dependencies in the web extension - this pulls in chevrotain and a bunch of other stuff
// Maybe we can split some code into multiple libraries?
/* eslint-disable no-restricted-globals */
import { css } from '@emotion/react';
import { canAccessTool, canPerformOperation, getUserAbility } from '@jetstream/acl';
import { logger } from '@jetstream/shared/client-logger';
import { APP_ROUTES, isPathAllowedByAccessProfile } from '@jetstream/shared/ui-router';
import type { Maybe, SalesforceOrgUi } from '@jetstream/types';
import { Grid, GridCol, Tabs } from '@jetstream/ui';
import { DEFAULT_PROFILE, fromAppState } from '@jetstream/ui/app-state';
import { useAtomValue, useSetAtom } from 'jotai';
import { type MouseEvent, useEffect, useMemo, useState } from 'react';
import { useResolvedColorScheme } from '../hooks/useResolvedColorScheme';
import { chromeSyncStorage, UserProfileState } from '../utils/extension.store';
import {
  getJetstreamAppUrl,
  getRecordPageObject,
  getRecordPageRecordId,
  getSafeSourcePath,
  initializeOrgForHost,
  isMyDomainApiHost,
  sendMessage,
} from '../utils/web-extension.utils';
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
  const searchParams = new URLSearchParams({ url: pageLink.link });

  if (pageLink.includeCurrentRecord && objectName) {
    const targetParams = new URLSearchParams({ objectName });
    if (recordId) {
      targetParams.set('recordId', recordId);
    }
    searchParams.set('url', `${pageLink.link}?${targetParams.toString()}`);
  }
  return getJetstreamAppUrl(sfHost, Object.fromEntries(searchParams));
}

type UserAbility = ReturnType<typeof getUserAbility>;

/** Where a keyboard shortcut lands, or undefined when the shortcut has nothing to open. */
function getCommandTarget(sfHost: string, command: Maybe<string>, recordId: Maybe<string>) {
  if (command === 'open-jetstream-home-page') {
    return getJetstreamAppUrl(sfHost, { url: '/home.html' });
  }
  if (command === 'open-view-record-modal' && recordId) {
    return getJetstreamAppUrl(sfHost, { action: 'VIEW_RECORD', actionValue: recordId });
  }
  return undefined;
}

/**
 * Opened by the page launcher or a keyboard shortcut. Verifies the Salesforce account for the launching page
 * (asking the user to confirm it when the page and API sessions differ), then shows the tools or forwards the shortcut.
 */
export function SalesforcePageTools() {
  const { authTokens } = useAtomValue(chromeSyncStorage);
  const userProfile = useAtomValue(UserProfileState);
  const [params] = useState(() => new URLSearchParams(location.search));
  const hostParam = params.get('host');
  // Every Salesforce link on this page is built from this host, so only a My Domain API host is accepted
  const sfHost = hostParam && isMyDomainApiHost(hostParam) ? hostParam : null;
  const sourcePath = getSafeSourcePath(params.get('sourcePath'));
  const command = params.get('command');
  const [needsConfirmation, setNeedsConfirmation] = useState(() => params.has('confirm'));
  const [error, setError] = useState('');
  const [org, setOrg] = useState<SalesforceOrgUi | null>(null);
  const [unconfirmedUsername, setUnconfirmedUsername] = useState('');

  const setSelectedOrgId = useSetAtom(fromAppState.selectedOrgIdState);
  const setSalesforceOrgs = useSetAtom(fromAppState.salesforceOrgsState);

  // A missing profile means no restrictions are known, which is full access, not an ability with no rules.
  const ability = useMemo(() => getUserAbility({ user: userProfile ?? DEFAULT_PROFILE, isBrowserExtension: true }), [userProfile]);
  // The record shortcut opens the same view as "View Current Record", so it follows the same Query gate
  const isCommandDenied = command === 'open-view-record-modal' && !canAccessTool(ability, 'query');
  const commandTarget = sfHost && !isCommandDenied ? getCommandTarget(sfHost, command, getRecordPageRecordId(sourcePath)) : undefined;
  // With no account to confirm, a shortcut goes straight to the app, which initializes the org itself.
  const shouldRedirectNow = !!authTokens?.loggedIn && !!commandTarget && !needsConfirmation;

  useEffect(() => {
    try {
      sendMessage({ message: 'VERIFY_AUTH' }).catch((err) => {
        logger.error('Error logging in', err);
      });
    } catch (err) {
      logger.error(err);
    }
  }, []);

  useEffect(() => {
    if (shouldRedirectNow && commandTarget) {
      location.replace(commandTarget);
    }
  }, [shouldRedirectNow, commandTarget]);

  useEffect(() => {
    if (!sfHost || !authTokens?.loggedIn || shouldRedirectNow || isCommandDenied) {
      return;
    }
    let active = true;
    (async () => {
      // The service worker does not release the session until the account is confirmed, only the name to ask about
      if (needsConfirmation) {
        const { username } = await sendMessage({ message: 'GET_SESSION_USERNAME', data: { salesforceHost: sfHost } });
        if (active) {
          setUnconfirmedUsername(username);
        }
        return;
      }
      const org = await initializeOrgForHost(sfHost);
      if (active) {
        setOrg(org);
        setSalesforceOrgs([org]);
        setSelectedOrgId(org.uniqueId);
      }
    })().catch((ex: Error) => {
      if (active) {
        setError(ex.message);
      }
    });
    return () => {
      active = false;
    };
  }, [sfHost, authTokens?.loggedIn, shouldRedirectNow, isCommandDenied, needsConfirmation, setSalesforceOrgs, setSelectedOrgId]);

  async function handleConfirmAccount() {
    const sessionBinding = params.get('sessionBinding');
    if (sessionBinding) {
      try {
        await sendMessage({ message: 'CONFIRM_PAGE_SESSION', data: { sessionBinding } });
      } catch (ex) {
        setError(ex instanceof Error ? ex.message : 'Unable to confirm the Salesforce account.');
        return;
      }
    }
    if (commandTarget) {
      location.replace(commandTarget);
      return;
    }
    setNeedsConfirmation(false);
  }

  if (!authTokens?.loggedIn) {
    return <p>Sign in to Jetstream from the extension toolbar to use page tools.</p>;
  }
  if (!sfHost) {
    return <p>Open Jetstream from the corresponding Salesforce My Domain. The session for this page could not be verified.</p>;
  }
  if (isCommandDenied) {
    return <p role="alert">Your Jetstream access profile does not include viewing records.</p>;
  }
  if (shouldRedirectNow) {
    return <p>Opening Jetstream…</p>;
  }
  if (error) {
    return <p role="alert">{error}</p>;
  }
  if (needsConfirmation && unconfirmedUsername) {
    return <ConfirmAccount username={unconfirmedUsername} sfHost={sfHost} onConfirm={handleConfirmAccount} />;
  }
  if (!org) {
    return <p>Loading Salesforce account…</p>;
  }
  return <PageToolsMenu org={org} sfHost={sfHost} sourcePath={sourcePath} ability={ability} />;
}

export function ConfirmAccount({ username, sfHost, onConfirm }: { username: string; sfHost: string; onConfirm: () => void }) {
  // On a Salesforce page this button is part of the page's DOM, so only a click made by the user counts as their answer
  function handleClick(event: MouseEvent<HTMLButtonElement>) {
    if (event.isTrusted) {
      onConfirm();
    }
  }

  return (
    <div className="slds-p-around_small">
      <p className="slds-m-bottom_small">
        Use {username} on {sfHost} for this page?
      </p>
      <button className="slds-button slds-button_brand" onClick={handleClick}>
        Use this account
      </button>
    </div>
  );
}

export function PageToolsMenu({
  org,
  sfHost,
  sourcePath,
  ability,
}: {
  org: SalesforceOrgUi;
  sfHost: string;
  sourcePath: string;
  ability: UserAbility;
}) {
  const resolvedScheme = useResolvedColorScheme();
  const recordId = getRecordPageRecordId(sourcePath);
  const objectName = getRecordPageObject(sourcePath);
  const canWriteRecords = canPerformOperation(ability, 'records.write');
  // Viewing and searching records is part of the Query tool, matching the web app where record and user search follow it
  const canQueryRecords = canAccessTool(ability, 'query');
  const pageLinks = useMemo(
    () => PAGE_LINKS.filter(({ link }) => isPathAllowedByAccessProfile(link, (tool) => canAccessTool(ability, tool))),
    [ability],
  );

  return (
    <>
      <div
        data-testid="jetstream-ext-popup-body"
        className="slds-popover__body slds-is-relative"
        css={css`
          position: relative;
          word-wrap: break-word;
        `}
      >
        <Tabs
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
                            href={getJetstreamAppUrl(sfHost, { action: 'VIEW_RECORD', actionValue: recordId })}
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
                            href={getJetstreamAppUrl(sfHost, { action: 'EDIT_RECORD', actionValue: recordId })}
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
                        href={getJetstreamAppUrl(sfHost, { action: 'CREATE_RECORD', actionValue: objectName })}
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
                    content: <SfdcPageButtonUserSearch sfHost={sfHost} sourcePath={sourcePath} />,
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
      <footer className="slds-popover__footer">
        <div className="slds-grid slds-grid_align-center slds-grid_vertical-align-center">
          <a
            href={getJetstreamAppUrl(sfHost)}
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
    </>
  );
}
