import type { AccessProfileToolKey } from '@jetstream/types';

type RouteKey =
  | 'HOME'
  | 'DESKTOP_APPLICATION'
  | 'BROWSER_EXTENSION'
  | 'SALESFORCE_ORG_GROUPS'
  | 'QUERY'
  | 'LOAD'
  | 'LOAD_MULTIPLE'
  | 'LOAD_MASS_UPDATE'
  | 'LOAD_CREATE_RECORD'
  | 'DATA_HISTORY'
  | 'AUTOMATION_CONTROL'
  | 'PERMISSION_MANAGER'
  | 'PERMISSION_ANALYSIS'
  | 'ACCESS_EXPLAINER'
  | 'PERMISSION_COMPARISON'
  | 'DATA_ANALYSIS'
  | 'SETUP_AUDIT_TRAIL'
  | 'DEPLOY_METADATA'
  | 'CREATE_FIELDS'
  | 'FORMULA_EVALUATOR'
  | 'RECORD_TYPE_MANAGER'
  | 'ANON_APEX'
  | 'APEX_TESTS'
  | 'DEBUG_LOG_VIEWER'
  | 'OBJECT_EXPORT'
  | 'SALESFORCE_API'
  | 'PLATFORM_EVENT_MONITOR'
  | 'SCRATCH_ORGS'
  | 'FEEDBACK_SUPPORT'
  | 'PROFILE'
  | 'TEAM_DASHBOARD'
  | 'TEAM_INVITE'
  | 'SETTINGS'
  | 'BILLING';

export interface RouteItem {
  ROUTE: string;
  SEARCH_PARAM: string | undefined;
  DOCS?: string;
  TITLE: string;
  DESCRIPTION: string;
  NEW_UNTIL?: number;
  /** Team access profile tool that grants this route, routes without one are always available */
  TOOL?: AccessProfileToolKey;
  /** Works across two orgs, so it is left out where only one org is ever connected (browser extension, canvas app) */
  REQUIRES_MULTIPLE_ORGS?: boolean;
  /**
   * The tool connects other orgs to Jetstream, so it is left out of the browser extension and the canvas app,
   * which only ever work with the org they are opened from.
   */
  MANAGES_ORG_CONNECTIONS?: boolean;
}

type RouteMap = Record<RouteKey, RouteItem>;

function getRoutePath(path: string): Pick<RouteItem, 'ROUTE' | 'SEARCH_PARAM'> {
  /**
   * In order for browser extension pages to be able to be opened in a new tab
   * we provide placeholder pages for all routes with extension so we can redirect back to app
   */
  if (globalThis.__IS_BROWSER_EXTENSION__) {
    const searchParams = new URLSearchParams(globalThis?.location?.search);
    searchParams.set('url', `${path}.html`);
    return {
      ROUTE: `${path}.html`,
      SEARCH_PARAM: searchParams.toString(),
    };
  }
  return {
    ROUTE: path,
    SEARCH_PARAM: undefined,
  };
}

export const APP_ROUTES: RouteMap = {
  HOME: {
    ...getRoutePath('/home'),
    TITLE: 'Home',
    DESCRIPTION: 'Welcome to Jetstream',
  },
  DESKTOP_APPLICATION: {
    ROUTE: 'https://getjetstream.app/desktop-app/',
    SEARCH_PARAM: undefined,
    DOCS: 'https://docs.getjetstream.app/desktop-app',
    TITLE: 'Desktop Application',
    DESCRIPTION: 'Use Jetstream on any Salesforce page with the desktop application',
    NEW_UNTIL: new Date(2025, 9, 31, 23, 59, 59).getTime(), // October 31, 2025
  },
  BROWSER_EXTENSION: {
    ROUTE: 'https://getjetstream.app/browser-extensions/',
    SEARCH_PARAM: undefined,
    DOCS: 'https://docs.getjetstream.app/browser-extension',
    TITLE: 'Browser Extension',
    DESCRIPTION: 'Use Jetstream on any Salesforce page with the browser extension',
    NEW_UNTIL: new Date(2025, 6, 31, 23, 59, 59).getTime(), // July 31, 2025
  },
  SALESFORCE_ORG_GROUPS: {
    ...getRoutePath('/org-groups'),
    DOCS: 'https://docs.getjetstream.app/org-groups',
    TITLE: 'Salesforce Org Groups',
    DESCRIPTION: 'Group your Salesforce orgs to work in isolation',
  },
  QUERY: {
    TOOL: 'query',
    ...getRoutePath('/query'),
    DOCS: 'https://docs.getjetstream.app/query',
    TITLE: 'Query Records',
    DESCRIPTION: 'Explore your object and fields and work with records',
  },
  LOAD: {
    TOOL: 'load',
    ...getRoutePath('/load'),
    DOCS: 'https://docs.getjetstream.app/load',
    TITLE: 'Load Records',
    DESCRIPTION: 'Load records from a file',
  },
  LOAD_MULTIPLE: {
    TOOL: 'load',
    ...getRoutePath('/load-multiple-objects'),
    DOCS: 'https://docs.getjetstream.app/load/with-related',
    TITLE: 'Load Records to Multiple Objects',
    DESCRIPTION: 'Load related records for one or more objects',
  },
  LOAD_MASS_UPDATE: {
    TOOL: 'update-records',
    ...getRoutePath('/update-records'),
    DOCS: 'https://docs.getjetstream.app/load/update-records',
    TITLE: 'Update Records Without a File',
    DESCRIPTION: 'Update records based on specified criteria',
  },
  LOAD_CREATE_RECORD: {
    TOOL: 'create-record',
    ...getRoutePath('/create-record'),
    DOCS: 'https://docs.getjetstream.app/load/create-record-without-file',
    TITLE: 'Create New Record',
    DESCRIPTION: 'Create new records without a file',
    NEW_UNTIL: new Date(2025, 6, 31, 23, 59, 59).getTime(), // July 31, 2025
  },
  DATA_HISTORY: {
    TOOL: 'data-history',
    ...getRoutePath('/data-history'),
    DOCS: 'https://docs.getjetstream.app/load/data-history',
    TITLE: 'Data History',
    DESCRIPTION: 'View a local history of the data modifications you have made with Jetstream',
    NEW_UNTIL: new Date(2026, 9, 31, 23, 59, 59).getTime(), // October 31, 2026
  },
  AUTOMATION_CONTROL: {
    TOOL: 'automation-control',
    ...getRoutePath('/automation-control'),
    DOCS: 'https://docs.getjetstream.app/automation-control',
    TITLE: 'Automation Control',
    DESCRIPTION: 'Turn on/off Flows, Process Builders, Triggers, Validation Rules, Workflow Rules',
  },
  PERMISSION_MANAGER: {
    TOOL: 'manage-permissions',
    ...getRoutePath('/permissions-manager'),
    DOCS: 'https://docs.getjetstream.app/permissions',
    TITLE: 'Manage Permissions',
    DESCRIPTION: 'View and update object, field, tab, system and custom permissions',
  },
  PERMISSION_ANALYSIS: {
    TOOL: 'permission-analysis',
    ...getRoutePath('/permission-analysis'),
    DOCS: 'https://docs.getjetstream.app/permission-analysis',
    TITLE: 'Permission Analysis',
    DESCRIPTION: 'Audit profiles and permission sets for over-access and export the findings',
  },
  ACCESS_EXPLAINER: {
    // Shares the Permission Analysis tool key so existing custom access profiles that allow it get this page too
    TOOL: 'permission-analysis',
    ...getRoutePath('/access-explainer'),
    DOCS: 'https://docs.getjetstream.app/permission-analysis#access-explainer',
    TITLE: 'Access Explainer',
    DESCRIPTION: "See why a user can or can't access an object, field or permission, and what grants or mutes it",
    NEW_UNTIL: new Date(2027, 1, 28, 23, 59, 59).getTime(), // February 28, 2027
  },
  PERMISSION_COMPARISON: {
    TOOL: 'permission-comparison',
    ...getRoutePath('/permission-comparison'),
    DOCS: 'https://docs.getjetstream.app/permission-comparison',
    TITLE: 'Compare Permissions',
    DESCRIPTION: 'Compare profiles and permission sets between two orgs and apply the differences',
    NEW_UNTIL: new Date(2027, 1, 28, 23, 59, 59).getTime(), // February 28, 2027
    REQUIRES_MULTIPLE_ORGS: true,
  },
  DATA_ANALYSIS: {
    TOOL: 'data-analysis',
    ...getRoutePath('/data-analysis'),
    DOCS: 'https://docs.getjetstream.app/data-analysis',
    TITLE: 'Data Analysis',
    DESCRIPTION: 'Field Usage and data coverage for selected Objects',
  },
  SETUP_AUDIT_TRAIL: {
    TOOL: 'setup-audit-trail',
    ...getRoutePath('/setup-audit-trail'),
    DOCS: 'https://docs.getjetstream.app/setup-audit-trail',
    TITLE: 'Setup Audit Trail',
    DESCRIPTION: 'Search, filter and export who changed what in Setup over the last 180 days',
    NEW_UNTIL: new Date(2027, 0, 31, 23, 59, 59).getTime(), // January 31, 2027
  },
  DEPLOY_METADATA: {
    TOOL: 'deploy-metadata',
    ...getRoutePath('/deploy-metadata'),
    DOCS: 'https://docs.getjetstream.app/deploy-metadata',
    TITLE: 'Deploy and Compare Metadata',
    DESCRIPTION: 'Move metadata between orgs, compare metadata between orgs, import/export metadata',
  },
  CREATE_FIELDS: {
    TOOL: 'create-fields',
    ...getRoutePath('/create-fields'),
    DOCS: 'https://docs.getjetstream.app/deploy-fields',
    TITLE: 'Create Object and Fields',
    DESCRIPTION: 'Create and update fields in bulk',
  },
  FORMULA_EVALUATOR: {
    TOOL: 'formula-evaluator',
    ...getRoutePath('/formula-evaluator'),
    DOCS: 'https://docs.getjetstream.app/deploy/formula-evaluator',
    TITLE: 'Formula Evaluator',
    DESCRIPTION: 'Create and test formulas',
  },
  RECORD_TYPE_MANAGER: {
    TOOL: 'record-type-manager',
    ...getRoutePath('/record-type-manager'),
    DOCS: 'https://docs.getjetstream.app/deploy/record-type-picklist-manager',
    TITLE: 'Record Type Picklist Manager',
    DESCRIPTION: 'View and update record type picklist values',
    NEW_UNTIL: new Date(2025, 6, 31, 23, 59, 59).getTime(), // July 31, 2025
  },
  ANON_APEX: {
    TOOL: 'anonymous-apex',
    ...getRoutePath('/apex'),
    DOCS: 'https://docs.getjetstream.app/developer/anonymous-apex',
    TITLE: 'Anonymous Apex',
    DESCRIPTION: 'Write and execute anonymous Apex',
  },
  APEX_TESTS: {
    TOOL: 'apex-tests',
    ...getRoutePath('/apex-tests'),
    DOCS: 'https://docs.getjetstream.app/developer/apex-tests',
    TITLE: 'Apex Test Runner',
    DESCRIPTION: 'Run Apex tests and view code coverage',
    NEW_UNTIL: new Date(2026, 10, 30, 23, 59, 59).getTime(), // November 30, 2026
  },
  DEBUG_LOG_VIEWER: {
    TOOL: 'debug-logs',
    ...getRoutePath('/debug-logs'),
    DOCS: 'https://docs.getjetstream.app/developer/debug-logs',
    TITLE: 'Debug Logs & Analyzer',
    DESCRIPTION: 'Capture, analyze, and trace debug logs for any user, or open any log file',
    NEW_UNTIL: new Date(2027, 1, 15, 23, 59, 59).getTime(), // February 15, 2027
  },
  OBJECT_EXPORT: {
    TOOL: 'object-export',
    ...getRoutePath('/object-export'),
    DOCS: 'https://docs.getjetstream.app/developer/export-object-metadata',
    TITLE: 'Export Object Metadata',
    DESCRIPTION: 'Export object and field metadata',
  },
  SALESFORCE_API: {
    TOOL: 'salesforce-api',
    ...getRoutePath('/salesforce-api'),
    DOCS: 'https://docs.getjetstream.app/developer/salesforce-api',
    TITLE: 'Salesforce API',
    DESCRIPTION: 'Interact with the Salesforce API',
  },
  SCRATCH_ORGS: {
    TOOL: 'scratch-orgs',
    MANAGES_ORG_CONNECTIONS: true,
    ...getRoutePath('/scratch-orgs'),
    DOCS: 'https://docs.getjetstream.app/developer/scratch-orgs',
    TITLE: 'Scratch Orgs',
    DESCRIPTION: 'View, create, log in to and delete the scratch orgs of your Dev Hub',
    NEW_UNTIL: new Date(2027, 1, 28, 23, 59, 59).getTime(), // February 28, 2027
  },
  PLATFORM_EVENT_MONITOR: {
    TOOL: 'platform-events',
    ...getRoutePath('/platform-event-monitor'),
    DOCS: 'https://docs.getjetstream.app/developer/platform-events',
    TITLE: 'Platform Events',
    DESCRIPTION: 'Subscribe to and publish Platform Events',
  },
  FEEDBACK_SUPPORT: {
    ...getRoutePath('/feedback'),
    DOCS: 'https://docs.getjetstream.app/feedback',
    TITLE: 'Feedback and Support',
    DESCRIPTION: 'Report bugs and request features',
  },
  PROFILE: {
    ...getRoutePath('/profile'),
    DOCS: 'https://docs.getjetstream.app/user-profile-and-settings/user-profile',
    TITLE: 'Profile',
    DESCRIPTION: 'Update your user profile',
  },
  TEAM_DASHBOARD: {
    ...getRoutePath('/teams'),
    // DOCS: 'https://docs.getjetstream.app/user-profile-and-settings/billing',
    TITLE: 'Team Dashboard',
    DESCRIPTION: 'Manage your Team and Team Members',
  },
  TEAM_INVITE: {
    ...getRoutePath('/teams/invite'),
    TITLE: 'Accept Team Invitation',
    DESCRIPTION: 'Accept your invitation to join the team',
  },
  SETTINGS: {
    ...getRoutePath('/settings'),
    DOCS: 'https://docs.getjetstream.app/user-profile-and-settings/settings',
    TITLE: 'User Settings',
    DESCRIPTION: 'Update your user settings',
  },
  BILLING: {
    ...getRoutePath('/settings/billing'),
    DOCS: 'https://docs.getjetstream.app/user-profile-and-settings/billing',
    TITLE: 'Billing',
    DESCRIPTION: 'Manage your Jetstream subscription',
  },
} as const;

/**
 * The team access profile tool that grants a pathname. Matching is by whole path segment so that
 * `/load` does not claim `/load-multiple-objects`, and ignores case because React Router matches paths
 * case-insensitively, so `/LOAD` renders the same page as `/load`.
 */
export function getAccessProfileToolForPath(pathname: string): AccessProfileToolKey | undefined {
  return Object.values(APP_ROUTES).find(({ ROUTE, TOOL }) => !!TOOL && isPathWithinRoute(pathname, ROUTE))?.TOOL;
}

function isPathWithinRoute(pathname: string, route: string): boolean {
  const normalizedPathname = pathname.toLowerCase();
  const normalizedRoute = route.toLowerCase();
  return normalizedPathname === normalizedRoute || normalizedPathname.startsWith(`${normalizedRoute}/`);
}

/**
 * Whether a route is offered in the running app. Tools that work across two orgs or connect other orgs are left out
 * where only one org is ever connected. The nav and the home page both use this, so flagging the route is all a new tool has to do.
 */
export function isRouteAvailableInApp(
  { REQUIRES_MULTIPLE_ORGS, MANAGES_ORG_CONNECTIONS }: RouteItem,
  { isSingleOrgApp }: { isSingleOrgApp: boolean },
): boolean {
  return !((REQUIRES_MULTIPLE_ORGS || MANAGES_ORG_CONNECTIONS) && isSingleOrgApp);
}

/** Same as `isRouteAvailableInApp`, for callers that only have a pathname (nav items) */
export function isPathAvailableInApp(pathname: string, app: { isSingleOrgApp: boolean }): boolean {
  return Object.values(APP_ROUTES)
    .filter(({ ROUTE }) => isPathWithinRoute(pathname, ROUTE))
    .every((route) => isRouteAvailableInApp(route, app));
}

/**
 * Whether a member can open a pathname. Routes that no tool grants are always available. Takes the tool check as a
 * callback so this library stays free of the ability.
 */
export function isPathAllowedByAccessProfile(pathname: string, canAccessTool: (tool: AccessProfileToolKey) => boolean): boolean {
  const tool = getAccessProfileToolForPath(pathname);
  return !tool || canAccessTool(tool);
}
