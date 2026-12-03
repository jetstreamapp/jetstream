import { css } from '@emotion/react';
import { canAccessTool } from '@jetstream/acl';
import { IconName, IconType } from '@jetstream/icon-factory';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { isBrowserExtension, isCanvasApp } from '@jetstream/shared/ui-utils';
import { AddOrgHandlerFn, FeatureFlagKey } from '@jetstream/types';
import { Badge, Icon, ScopedNotification } from '@jetstream/ui';
import { abilityState, analysisToolsAccessState, featureFlagsState } from '@jetstream/ui/app-state';
import classNames from 'classnames';
import { useAtomValue } from 'jotai';
import { Fragment, useRef } from 'react';
import { Link } from 'react-router';
import { ProBadge } from '../ProBadge';
import { AppHomeAlternativeApplicationFormats } from './AppHomeAlternativeApplicationFormats';
import { AppHomeOrgExpirationBanner } from './AppHomeOrgExpirationBanner';
import { AppHomeOrganizations } from './AppHomeOrganizations';

type HomeRouteItem = (typeof APP_ROUTES)[keyof typeof APP_ROUTES];

interface HomeCard {
  title: string;
  icon: { type: string; icon: string };
  items: HomeRouteItem[];
  /** Optional feature flag gate — when set, the card only renders if the flag is enabled for the user. */
  flag?: FeatureFlagKey;
  /** Paid-only Analysis Tools: the card stays visible but is locked with an upgrade prompt when not entitled. */
  requiresPro?: boolean;
}

const HOME_ITEMS: HomeCard[] = [
  {
    title: 'Query',
    icon: { type: 'standard', icon: 'record_lookup' },
    items: [APP_ROUTES.QUERY],
  },
  {
    title: 'Load',
    icon: { type: 'standard', icon: 'record_update' },
    items: [APP_ROUTES.LOAD, APP_ROUTES.LOAD_MULTIPLE, APP_ROUTES.LOAD_MASS_UPDATE, APP_ROUTES.LOAD_CREATE_RECORD, APP_ROUTES.DATA_HISTORY],
  },
  {
    title: 'Automation',
    icon: { type: 'standard', icon: 'activations' },
    items: [APP_ROUTES.AUTOMATION_CONTROL],
  },
  {
    title: 'Permissions',
    icon: { type: 'standard', icon: 'portal' },
    items: [APP_ROUTES.PERMISSION_MANAGER],
  },
  {
    title: 'Analysis',
    icon: { type: 'standard', icon: 'data_streams' },
    items: [APP_ROUTES.PERMISSION_ANALYSIS, APP_ROUTES.ACCESS_EXPLAINER, APP_ROUTES.DATA_ANALYSIS],
    flag: 'analysis-tools',
    requiresPro: true,
  },
  {
    title: 'Deploy',
    icon: { type: 'standard', icon: 'asset_relationship' },
    items: [APP_ROUTES.DEPLOY_METADATA, APP_ROUTES.CREATE_FIELDS, APP_ROUTES.RECORD_TYPE_MANAGER, APP_ROUTES.FORMULA_EVALUATOR],
  },
  {
    title: 'Developer Tools',
    icon: { type: 'standard', icon: 'apex' },
    items: [
      APP_ROUTES.ANON_APEX,
      APP_ROUTES.APEX_TESTS,
      APP_ROUTES.DEBUG_LOG_VIEWER,
      APP_ROUTES.SCRATCH_ORGS,
      APP_ROUTES.SETUP_AUDIT_TRAIL,
      APP_ROUTES.OBJECT_EXPORT,
      APP_ROUTES.SALESFORCE_API,
      APP_ROUTES.PLATFORM_EVENT_MONITOR,
    ],
  },
];

const CURRENT_TIME = new Date().getTime();

interface AppHomeProps {
  showAlternativeAppFormats: boolean;
  hideConnectedAppBanner?: boolean;
  /**
   * If provided, this will be used instead of the default addOrg function when reconnecting an org.
   * This is used in the desktop app to open the browser for the login process.
   */
  onAddOrgHandlerFn?: AddOrgHandlerFn;
}

export const AppHome = ({ showAlternativeAppFormats, hideConnectedAppBanner = false, onAddOrgHandlerFn }: AppHomeProps) => {
  const featureFlags = useAtomValue(featureFlagsState);
  const homeRef = useRef<HTMLDivElement>(null);
  const ability = useAtomValue(abilityState);
  const { hasAnalysisToolsAccess } = useAtomValue(analysisToolsAccessState);
  // Tools that connect other orgs make no sense where Jetstream is tied to the org it was opened from
  const isSingleOrgSurface = isBrowserExtension() || isCanvasApp();
  // Tools outside the member's team access profile are removed, along with any card left empty
  const visibleHomeItems = HOME_ITEMS.filter((card) => !card.flag || featureFlags[card.flag])
    .map((card) => ({
      ...card,
      items: card.items.filter(
        ({ TOOL, MANAGES_ORG_CONNECTIONS }) => (!TOOL || canAccessTool(ability, TOOL)) && !(MANAGES_ORG_CONNECTIONS && isSingleOrgSurface),
      ),
    }))
    .filter((card) => card.items.length > 0);
  return (
    <div
      ref={homeRef}
      // Programmatic focus target only - see the org expiration banner's fallbackFocusRef
      tabIndex={-1}
      className="slds-m-top_small"
      css={css`
        outline: none;
        min-width: 300px;
        max-width: calc(33em * 3);
        overflow-x: auto;
        margin-left: auto;
        margin-right: auto;

        @media (max-width: 768px) {
          max-width: 100%;
        }
      `}
    >
      <div
        css={css`
          display: grid;
          gap: 1em;
          grid-template-columns: repeat(3, minmax(5em, 30em));
          justify-content: center;

          @media (max-width: 1024px) {
            grid-template-columns: repeat(2, minmax(5em, 30em));
          }

          @media (max-width: 768px) {
            grid-template-columns: repeat(1, minmax(5em, 30em));
          }
        `}
      >
        <div
          css={css`
            grid-column: span 3;

            @media (max-width: 1024px) {
              grid-column: span 2;
            }

            @media (max-width: 768px) {
              grid-column: span 1;
            }
          `}
        >
          <AppHomeOrgExpirationBanner
            canManageConnections={!isSingleOrgSurface}
            fallbackFocusRef={homeRef}
            onAddOrgHandlerFn={onAddOrgHandlerFn}
          />
          {!hideConnectedAppBanner && (
            <ScopedNotification theme="light">
              Salesforce updated their{' '}
              <a
                href="https://help.salesforce.com/s/articleView?id=005132365&type=1"
                target="_blank"
                rel="noreferrer"
                aria-label="Salesforce Connected Apps documentation"
              >
                Connected Apps security requirements
              </a>
              . You may need to{' '}
              <a
                href="https://docs.getjetstream.app/install-connected-app"
                target="_blank"
                rel="noreferrer"
                aria-label="Installing Jetstream connected app"
              >
                install the Jetstream Connected App
              </a>{' '}
              to connect to new orgs.
            </ScopedNotification>
          )}
        </div>
        <AppHomeOrganizations />
        {visibleHomeItems.length === 0 && (
          <div
            css={css`
              grid-column: 1 / -1;
            `}
          >
            <ScopedNotification theme="info">
              No tools are available to you. Contact your Jetstream administrator to request access.
            </ScopedNotification>
          </div>
        )}
        {visibleHomeItems.map((card) => {
          const locked = !!card.requiresPro && !hasAnalysisToolsAccess;
          return (
            <div key={card.title} className="slds-card slds-box_x-small">
              <article className="slds-tile slds-media">
                <div className="slds-media__figure">
                  {card.icon && (
                    <Icon
                      type={card.icon.type as IconType}
                      icon={card.icon.icon as IconName}
                      containerClassname="slds-icon_container"
                      className={classNames(
                        'slds-icon slds-icon_container slds-icon_small',
                        `slds-icon-${card.icon.type}-${card.icon.icon.replaceAll('_', '-')}`,
                      )}
                    />
                  )}
                </div>
                <div className="slds-media__body">
                  <h3
                    className="slds-text-title_caps slds-grid slds-grid_vertical-align-center"
                    css={css`
                      line-height: 1.5rem;
                      font-size: 0.85rem;
                      font-weight: 600;
                    `}
                  >
                    {card.title}
                    {card.requiresPro && <ProBadge className="slds-m-left_x-small" />}
                  </h3>
                  <div className="slds-tile__detail slds-p-bottom_small">
                    <dl className="slds-list_vertical slds-wrap">
                      {card.items.map(({ DESCRIPTION, ROUTE, SEARCH_PARAM, TITLE, DOCS, NEW_UNTIL }) => (
                        <Fragment key={ROUTE}>
                          <dt
                            className="slds-item_label slds-text-color_weak slds-truncate slds-p-top_small"
                            css={css`
                              line-height: 1.2rem;
                            `}
                          >
                            {locked ? (
                              <span className="slds-text-heading_small slds-text-color_weak">{TITLE}</span>
                            ) : (
                              <Link to={{ pathname: ROUTE, search: SEARCH_PARAM }} className="slds-text-heading_small">
                                {TITLE}
                              </Link>
                            )}
                            {NEW_UNTIL && NEW_UNTIL >= CURRENT_TIME && (
                              <Badge type="success" className="slds-m-left_xx-small">
                                NEW
                              </Badge>
                            )}
                          </dt>
                          <dd className="slds-item_detail">{DESCRIPTION}</dd>
                          {/* Docs stay visible while locked — someone deciding whether to upgrade needs to read what the feature does. */}
                          {DOCS && (
                            <a href={DOCS} target="_blank" className="slds-text-body_small" rel="noreferrer">
                              Documentation
                              <Icon
                                type="utility"
                                icon="help_doc_ext"
                                className="slds-icon slds-icon_xx-small slds-icon-text-default slds-m-left_xx-small"
                                omitContainer
                              />
                            </a>
                          )}
                        </Fragment>
                      ))}
                    </dl>
                    {locked && (
                      <div className="slds-p-top_small slds-m-top_small slds-border_top">
                        <p className="slds-text-body_small slds-text-color_weak slds-m-top_xx-small">
                          These features require a paid plan. <Link to={APP_ROUTES.BILLING.ROUTE}>Upgrade</Link>.
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              </article>
            </div>
          );
        })}

        {showAlternativeAppFormats ? <AppHomeAlternativeApplicationFormats /> : null}
      </div>
    </div>
  );
};
