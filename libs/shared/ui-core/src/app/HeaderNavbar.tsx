import { css } from '@emotion/react';
import { AppAbility, canAccessTool } from '@jetstream/acl';
import type { ReleasePlatform } from '@jetstream/release-notes';
import { jetstreamIconProUrl, jetstreamLogoProUrl, jetstreamLogoUrl } from '@jetstream/shared/assets';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { isBrowserExtension, isCanvasApp, openDesktopSettings } from '@jetstream/shared/ui-utils';
import { AddOrgHandlerFn, ColorScheme, DropDownItem, UserProfileUi } from '@jetstream/types';
import { Header, HeaderAction, HeaderActionOverflow, Icon, Navbar, UpgradeToProButton, UserFeedbackPopover } from '@jetstream/ui';
import {
  abilityState,
  applicationCookieState,
  hasPaidPlanState,
  isReadOnlyUserState,
  selectedOrgStateWithoutPlaceholder,
  userProfileState,
  useUserPreferenceState,
} from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { Fragment, lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { useNavigate } from 'react-router';
import Jobs from '../jobs/Jobs';
import OrgsDropdown from '../orgs/OrgsDropdown';
import { SelectedOrgReadOnly } from '../orgs/SelectedOrgReadOnly';
import { QuickQueryPopover } from '../query/QuickQueryPopover';
import { RecordSearchPopover } from '../record/RecordSearchPopover';
import { UserSearchPopover } from '../record/UserSearchPopover';
import { HeaderDataHistoryButton } from './DataHistoryLinks';
import { ErrorBoundaryEmptyFallback } from './ErrorBoundaryEmptyFallback';
import HeaderDonatePopover from './HeaderDonatePopover';
import HeaderHelpPopover from './HeaderHelpPopover';
import { useHeaderNavbarItems } from './HeaderNavbarItems';
import { getReadOnlyUserNavbarItems } from './HeaderNavbarReadOnlyUserItems';
import HeaderUpdateNotification from './HeaderUpdateNotification';
import type { HeaderWhatsNewPopoverProps } from './HeaderWhatsNewPopover';
import NotificationsRequestModal from './NotificationsRequestModal';

// Lazy-loaded so the popover (and the release-notes fetch/validation code behind it) is code-split
// into its own async chunk instead of being inlined into the main app bundle. The release-note data
// itself is fetched at runtime from docs.getjetstream.app/release-notes.json when the popover mounts.
// The type-only import above keeps the runtime module out of the eager graph.
const LazyHeaderWhatsNewPopover = lazy(() => import('./HeaderWhatsNewPopover'));

function HeaderWhatsNewPopover(props: HeaderWhatsNewPopoverProps) {
  return (
    <Suspense fallback={null}>
      <LazyHeaderWhatsNewPopover {...props} />
    </Suspense>
  );
}

// Temporarily disabled for the initial release-notes launch — we're starting with the docs-site
// blog (docs.getjetstream.app/release-notes) only. Flip to `true` to restore the in-app "What's New"
// popover once its known issues are addressed: the popover can exceed the viewport height without
// scrolling, and its bell icon collides with the background-jobs bell right next to it.
const SHOW_WHATS_NEW_POPOVER = false;

/**
 * How each collapsible header action appears in the "More" menu, keyed by action id. `collapseOrder` is the order
 * actions move into "More" as the window narrows, lowest first. Actions missing from this table never collapse: the
 * ones carrying live state (background jobs, desktop update status) or revenue (Upgrade).
 */
const HEADER_ACTION_OVERFLOW = {
  donate: { label: 'Donate', icon: { type: 'custom', icon: 'heart' }, collapseOrder: 1 },
  'data-history': { label: 'Data History', icon: { type: 'utility', icon: 'clock' }, collapseOrder: 2 },
  'whats-new': { label: "What's New", icon: { type: 'utility', icon: 'notification' }, collapseOrder: 3 },
  help: { label: 'Help', icon: { type: 'utility', icon: 'help' }, collapseOrder: 4 },
  'user-search': { label: 'Search Users', icon: { type: 'utility', icon: 'people' }, collapseOrder: 5 },
  'record-search': { label: 'View Record Details', icon: { type: 'utility', icon: 'record_lookup' }, collapseOrder: 6 },
  'quick-query': { label: 'Quick Query', icon: { type: 'utility', icon: 'search' }, collapseOrder: 7 },
} as const satisfies Record<string, HeaderActionOverflow>;

export interface HeaderNavbarProps {
  isBillingEnabled: boolean;
  isEmbeddedApp?: boolean;
  isDesktop?: boolean;
  /** When true, the "Open Fullscreen" button is hidden (canvas app is already fullscreen). */
  isFullscreen?: boolean;
  /** Reserve empty space in place of the logo, e.g. to clear the macOS desktop window's traffic lights */
  logoPlaceholderWidth?: string;
  onAddOrgHandlerFn?: AddOrgHandlerFn;
  onLogoutHandlerFn?: () => void;
  colorScheme?: ColorScheme;
  onColorSchemeChange?: (colorScheme: ColorScheme) => void;
}

/**
 * The pro logo is light-on-dark and reads fine in both schemes. The free logo is dark-on-transparent and disappears
 * against dark surfaces, so invert it when the resolved color scheme is dark. Explicit dark pick lands via the body
 * class; system pick falls through to prefers-color-scheme. The compact logo mark is a coloured tile and never needs it.
 */
const freeLogoCss = css`
  body.slds-color-scheme--dark & {
    filter: invert(1);
  }

  @media (prefers-color-scheme: dark) {
    body.slds-color-scheme--system & {
      filter: invert(1);
    }
  }
`;

function logout(serverUrl: string) {
  const logoutUrl = `${serverUrl}/api/auth/logout`;
  // eslint-disable-next-line no-restricted-globals
  location.href = logoutUrl;
}

function getMenuItems({
  ability,
  userProfile,
  deniedNotifications,
  isBillingEnabled,
  isDesktop,
  colorScheme,
  showThemePicker,
}: {
  ability: AppAbility;
  userProfile: UserProfileUi;
  deniedNotifications?: boolean;
  isBillingEnabled: boolean;
  isDesktop: boolean;
  colorScheme: ColorScheme;
  showThemePicker: boolean;
}) {
  const menu: DropDownItem[] = [];

  if (ability.can('read', 'Profile')) {
    menu.push({ id: 'profile', value: 'Profile', subheader: userProfile.email, icon: { type: 'utility', icon: 'profile_alt' } });
  } else if (isDesktop) {
    // Desktop has no profile page - the signed in account is shown at the top of Settings instead
    menu.push({ id: 'account', value: 'Account', subheader: userProfile.email, icon: { type: 'utility', icon: 'profile_alt' } });
  }

  if (ability.can('read', 'Settings')) {
    menu.push({ id: 'settings', value: 'Settings', icon: { type: 'utility', icon: 'settings' } });
  }

  if (ability.can('read', 'Team')) {
    menu.push({ id: 'team-dashboard', value: 'Team Dashboard', icon: { type: 'utility', icon: 'people' } });
  }

  if (isBillingEnabled && ability.can('read', 'Billing')) {
    menu.push({ id: 'billing', value: 'Billing & Subscription', subheader: 'Billing', icon: { type: 'utility', icon: 'billing' } });
  }

  if (deniedNotifications && ability.can('read', 'Settings') && window.Notification && window.Notification.permission === 'default') {
    menu.push({
      id: 'enable-notifications',
      value: 'Enable Notifications',
      subheader: 'Notifications',
      icon: { type: 'utility', icon: 'notification' },
    });
  }

  if (showThemePicker) {
    menu.push(
      {
        id: 'theme-light',
        subheader: 'Theme',
        value: 'Light Mode',
        icon: { type: 'utility', icon: colorScheme === 'light' ? 'check' : 'light_bulb' },
      },
      {
        id: 'theme-dark',
        // ReactNode value bypasses DropDown's string rendering, so the icon markup is replicated here
        value: (
          <span className="slds-truncate" title="Dark Mode">
            <Icon
              type="utility"
              icon={colorScheme === 'dark' ? 'check' : 'color_swatch'}
              omitContainer
              className="slds-icon slds-icon_x-small slds-icon-text-default slds-m-right_x-small"
            />
            Dark Mode
            <span className="slds-badge slds-m-left_x-small">Beta</span>
          </span>
        ),
      },
      {
        id: 'theme-system',
        value: 'Match Device',
        icon: { type: 'utility', icon: colorScheme === 'system' ? 'check' : 'desktop_and_phone' },
        trailingDivider: true,
      },
    );
  }

  menu.push({ id: 'nav-user-logout', subheader: 'Logout', value: 'Logout', icon: { type: 'utility', icon: 'logout' } });
  return menu;
}

export const HeaderNavbar = ({
  isBillingEnabled,
  isEmbeddedApp = false,
  isDesktop = false,
  isFullscreen = false,
  logoPlaceholderWidth,
  onAddOrgHandlerFn,
  onLogoutHandlerFn,
  colorScheme: colorSchemeOverride,
  onColorSchemeChange,
}: HeaderNavbarProps) => {
  const navigate = useNavigate();
  const ability = useAtomValue(abilityState);
  const userProfile = useAtomValue(userProfileState);
  const isReadOnlyUser = useAtomValue(isReadOnlyUserState);
  const selectedOrg = useAtomValue(selectedOrgStateWithoutPlaceholder);
  const hasPaidPlan = useAtomValue(hasPaidPlanState);
  const applicationState = useAtomValue(applicationCookieState);
  const [userPreferences, setUserPreferences] = useUserPreferenceState();
  const deniedNotifications = userPreferences?.deniedNotifications;
  // Embedded hosts inject the value + setter; web/desktop fall back to the IndexedDB-backed preference.
  const colorScheme: ColorScheme = colorSchemeOverride ?? userPreferences?.colorScheme ?? 'light';
  // Canvas normally hides the picker; show it when a host wires up its own persistence.
  const showThemePicker = !isCanvasApp() || !!onColorSchemeChange;
  const [enableNotifications, setEnableNotifications] = useState(false);
  const [userMenuItems, setUserMenuItems] = useState<DropDownItem[]>([]);
  const navbarItems = useHeaderNavbarItems();
  const readOnlyUserNavbarItems = useMemo(() => getReadOnlyUserNavbarItems(ability), [ability]);

  function applyColorScheme(nextColorScheme: ColorScheme) {
    if (onColorSchemeChange) {
      onColorSchemeChange(nextColorScheme);
    } else {
      setUserPreferences({ ...userPreferences, colorScheme: nextColorScheme });
    }
  }

  function handleUserMenuSelection(id: string) {
    switch (id) {
      case 'profile':
        navigate(APP_ROUTES.PROFILE.ROUTE);
        break;
      case 'account':
        if (isDesktop) {
          openDesktopSettings('account');
        } else {
          navigate({ pathname: APP_ROUTES.SETTINGS.ROUTE, hash: 'account' });
        }
        break;
      case 'team-dashboard': {
        if (isDesktop) {
          window.open(`${applicationState.serverUrl}/app/teams`, '_blank');
        } else {
          navigate(APP_ROUTES.TEAM_DASHBOARD.ROUTE);
        }
        break;
      }
      case 'billing':
        navigate(APP_ROUTES.BILLING.ROUTE);
        break;
      case 'settings':
        // Desktop opens Settings in its own window so the current page is kept
        if (isDesktop) {
          openDesktopSettings();
        } else {
          navigate(APP_ROUTES.SETTINGS.ROUTE);
        }
        break;
      case 'nav-user-logout':
        onLogoutHandlerFn ? onLogoutHandlerFn() : logout(applicationState.serverUrl);
        break;
      case 'enable-notifications':
        setEnableNotifications(true);
        break;
      case 'theme-light':
        applyColorScheme('light');
        break;
      case 'theme-dark':
        applyColorScheme('dark');
        break;
      case 'theme-system':
        applyColorScheme('system');
        break;
      default:
        break;
    }
  }

  function handleNotificationMenuClosed(isEnabled: boolean) {
    setEnableNotifications(false);
    setUserMenuItems(
      getMenuItems({ ability, userProfile, deniedNotifications: !isEnabled, isBillingEnabled, isDesktop, colorScheme, showThemePicker }),
    );
  }

  useEffect(() => {
    setUserMenuItems(
      getMenuItems({ ability, userProfile, deniedNotifications, isBillingEnabled, isDesktop, colorScheme, showThemePicker }),
    );
  }, [ability, userProfile, deniedNotifications, isBillingEnabled, isDesktop, colorScheme, showThemePicker]);

  const handleCheckForUpdates = () => {
    if (window.electronAPI) {
      window.electronAPI.checkForUpdates(true);
    }
  };

  const handleInstallUpdate = () => {
    if (window.electronAPI) {
      window.electronAPI.installUpdate();
    }
  };

  // Show "Open Fullscreen" button in canvas app when not already on the fullscreen VF page
  const showFullscreenLink = isCanvasApp() && !isFullscreen;
  const instanceUrl = selectedOrg?.instanceUrl;

  const releaseNotePlatform: ReleasePlatform = isDesktop ? 'desktop' : isBrowserExtension() ? 'extension' : 'web';

  const canUseQueryTool = canAccessTool(ability, 'query');
  const canUseDataHistory = canAccessTool(ability, 'data-history');

  // Quick Query, record search and user search need a working org (they render nothing without one)
  const hasUsableOrg = !!selectedOrg?.uniqueId && !selectedOrg.connectionError;

  const headerActions = useMemo((): HeaderAction[] => {
    // Spreads to nothing while the in-app popover is disabled (see SHOW_WHATS_NEW_POPOVER above).
    const whatsNewActions: HeaderAction[] = SHOW_WHATS_NEW_POPOVER
      ? [
          {
            id: 'whats-new',
            content: <HeaderWhatsNewPopover platform={releaseNotePlatform} />,
            overflow: HEADER_ACTION_OVERFLOW['whats-new'],
          },
        ]
      : [];
    const helpAction: HeaderAction = {
      id: 'help',
      content: <HeaderHelpPopover />,
      overflow: HEADER_ACTION_OVERFLOW.help,
    };

    // Quick Query, record search and user search all read records, so they follow the member's access to the
    // Query tool. Leaving them unmounted also unregisters their keyboard shortcuts.
    const toolActions: HeaderAction[] = [];
    if (canUseQueryTool && hasUsableOrg) {
      toolActions.push(
        {
          id: 'quick-query',
          content: <QuickQueryPopover />,
          overflow: HEADER_ACTION_OVERFLOW['quick-query'],
        },
        {
          id: 'record-search',
          content: <RecordSearchPopover />,
          overflow: HEADER_ACTION_OVERFLOW['record-search'],
        },
        {
          id: 'user-search',
          content: <UserSearchPopover />,
          overflow: HEADER_ACTION_OVERFLOW['user-search'],
        },
      );
    }
    // Always visible - the bell carries the running job count and finished-job notifications
    toolActions.push({ id: 'jobs', content: <Jobs /> });
    if (canUseDataHistory) {
      toolActions.push({
        id: 'data-history',
        content: <HeaderDataHistoryButton />,
        overflow: HEADER_ACTION_OVERFLOW['data-history'],
      });
    }

    if (isReadOnlyUser) {
      return [...whatsNewActions, helpAction];
    }

    if (isEmbeddedApp || isDesktop) {
      const items: HeaderAction[] = [];

      if (showFullscreenLink && instanceUrl) {
        items.push({
          id: 'open-fullscreen',
          content: (
            <a
              href={`${instanceUrl}/apex/jetstream__JetstreamPage`}
              target="_blank"
              rel="noopener noreferrer"
              className="slds-button slds-button_neutral slds-button_small"
            >
              <Icon type="utility" icon="new_window" className="slds-button__icon slds-button__icon_left" omitContainer />
              Open Fullscreen
            </a>
          ),
        });
      }

      items.push(...toolActions);

      // Always visible on desktop - it only shows something when there is an update to act on
      if (isDesktop) {
        items.push({
          id: 'update-notification',
          content: <HeaderUpdateNotification onCheckForUpdates={handleCheckForUpdates} onInstallUpdate={handleInstallUpdate} />,
        });
      }

      items.push(...whatsNewActions, helpAction);
      return items;
    }

    if (!isBillingEnabled) {
      return [
        ...toolActions,
        ...whatsNewActions,
        helpAction,
        {
          id: 'donate',
          content: <HeaderDonatePopover />,
          overflow: HEADER_ACTION_OVERFLOW.donate,
        },
      ];
    }

    if (!hasPaidPlan) {
      return [{ id: 'upgrade-to-pro', content: <UpgradeToProButton /> }, ...toolActions, ...whatsNewActions, helpAction];
    }

    return [...toolActions, ...whatsNewActions, helpAction];
  }, [
    canUseQueryTool,
    canUseDataHistory,
    hasUsableOrg,
    isReadOnlyUser,
    isEmbeddedApp,
    isDesktop,
    isBillingEnabled,
    hasPaidPlan,
    showFullscreenLink,
    instanceUrl,
    releaseNotePlatform,
  ]);

  const isPaidLikeLogo = isEmbeddedApp || isDesktop || hasPaidPlan;

  return (
    <Fragment>
      {enableNotifications && <NotificationsRequestModal userInitiated onClose={handleNotificationMenuClosed} />}
      <Header
        userProfile={userProfile}
        isReadOnlyUser={isReadOnlyUser}
        logo={isPaidLikeLogo ? jetstreamLogoProUrl : jetstreamLogoUrl}
        logoIcon={jetstreamIconProUrl}
        logoCss={isPaidLikeLogo ? undefined : freeLogoCss}
        logoPlaceholderWidth={logoPlaceholderWidth}
        orgs={isEmbeddedApp ? <SelectedOrgReadOnly /> : <OrgsDropdown onAddOrgHandlerFn={onAddOrgHandlerFn} />}
        userMenuItems={userMenuItems}
        actions={headerActions}
        isEmbeddedApp={isEmbeddedApp}
        onUserMenuItemSelected={handleUserMenuSelection}
      >
        <Navbar
          items={isReadOnlyUser ? readOnlyUserNavbarItems : navbarItems}
          // Canvas has no feedback endpoint
          trailingContent={
            isCanvasApp() ? undefined : (
              <ErrorBoundary FallbackComponent={ErrorBoundaryEmptyFallback}>
                <UserFeedbackPopover />
              </ErrorBoundary>
            )
          }
        />
      </Header>
    </Fragment>
  );
};

export default HeaderNavbar;
