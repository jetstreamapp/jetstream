const sidebar = {
  sidebar: [
    {
      type: 'category',
      label: 'Getting Started',
      items: [
        'getting-started/overview',
        'getting-started/security',
        'getting-started/salesforce-oauth-security',
        'getting-started/install-connected-app',
        'getting-started/required-permissions',
        'getting-started/salesforce-data-access',
        'getting-started/troubleshooting',
        'getting-started/org-groups',
        'getting-started/feedback',
        'getting-started/history-data-sync/history-data-sync',
      ],
    },
    {
      type: 'category',
      label: 'Platforms',
      items: [
        'getting-started/web-application',
        {
          type: 'category',
          label: 'Desktop Application',
          link: { type: 'doc', id: 'getting-started/desktop-app' },
          items: ['getting-started/desktop-app-updates', 'getting-started/desktop-app-windows-deployment'],
        },
        'getting-started/browser-extension/browser-extension',
        'getting-started/managed-package/managed-package',
      ],
    },
    {
      type: 'category',
      label: 'User Profile and Settings',
      items: ['user-profile-and-settings/user-profile', 'user-profile-and-settings/billing', 'user-profile-and-settings/settings'],
    },
    {
      type: 'category',
      label: 'Team Management',
      items: [
        'team-management/team-management',
        // Add 'team-management/access-profiles' here when the team-access-profiles feature flag is turned on by default
        {
          type: 'category',
          label: 'Single Sign-On (SSO)',
          items: [
            'team-management/sso/sso-overview',
            'team-management/sso/domain-verification',
            'team-management/sso/sso-azure',
            'team-management/sso/sso-google',
            'team-management/sso/sso-okta',
            'team-management/sso/sso-generic',
          ],
        },
      ],
    },
    {
      type: 'category',
      label: 'Query',
      items: ['query/query', 'query/query-results', 'query/download-attachments'],
    },
    {
      type: 'category',
      label: 'Load',
      items: [
        'load/load',
        'load/load-custom-metadata',
        'load/load-attachments',
        'load/load-with-related',
        'load/update-records',
        'load/create-record-without-file',
        'load/data-history',
        // load/data-migration is left out while its feature flag defaults to off - add it here at GA
      ],
    },
    'automation-control/automation-control',
    'permissions/permissions',
    'setup-audit-trail/setup-audit-trail',
    {
      type: 'category',
      label: 'Analysis Tools',
      items: ['analysis/permission-analysis', 'analysis/data-analysis'],
    },
    {
      type: 'category',
      label: 'Deploy Metadata',
      items: [
        'deploy/deploy-metadata',
        'deploy/deploy-object',
        'deploy/deploy-fields',
        'deploy/record-type-picklist-manager',
        'deploy/formula-evaluator',
      ],
    },
    {
      type: 'category',
      label: 'Developer Tools',
      items: [
        'developer/anonymous-apex',
        'developer/apex-tests',
        'developer/debug-logs',
        'developer/scratch-orgs',
        'developer/export-object-metadata',
        'developer/salesforce-api',
        'developer/platform-events',
      ],
    },
    'other/other-useful-features',
    {
      type: 'link',
      label: 'Release Notes',
      href: '/release-notes',
    },
  ],
};

export default sidebar;
