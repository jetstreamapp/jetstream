import { expect, test } from '../../fixtures/fixtures';

test.beforeEach(async ({ page }) => {
  await page.goto('/app');
});

test.describe.configure({ mode: 'parallel' });

const testCases = [
  { cardTitle: 'QUERY', menu: 'Query Records', items: [{ link: 'Query Records', path: '/query' }] },
  {
    cardTitle: 'LOAD',
    menu: 'Load Records',
    items: [
      { link: 'Load Records', path: '/load' },
      { link: 'Load Records to Multiple Objects', path: '/load-multiple-objects' },
      { link: 'Update Records Without a File', path: '/update-records' },
    ],
  },
  { cardTitle: 'AUTOMATION', menu: 'Automation Control', items: [{ link: 'Automation Control', path: '/automation-control' }] },
  { cardTitle: 'PERMISSIONS', menu: 'Manage Permissions', items: [{ link: 'Manage Permissions', path: '/permissions-manager' }] },
  {
    cardTitle: 'Analysis',
    menu: 'Analysis Tools',
    items: [
      { link: 'Permission Analysis', path: '/permission-analysis' },
      { link: 'Access Explainer', path: '/access-explainer' },
      { link: 'Compare Permissions', path: '/permission-comparison' },
      { link: 'Data Analysis', path: '/data-analysis' },
    ],
  },
  {
    cardTitle: 'DEPLOY',
    menu: 'Deploy Metadata',
    items: [
      { link: 'Deploy and Compare Metadata', path: '/deploy-metadata' },
      { link: 'Create Object and Fields', path: '/create-fields' },
      { link: 'Formula Evaluator', path: '/formula-evaluator' },
    ],
  },
  {
    cardTitle: 'DEVELOPER TOOLS',
    menu: 'Developer Tools',
    items: [
      { link: 'Anonymous Apex', path: '/apex' },
      { link: 'Apex Test Runner', path: '/apex-tests' },
      { link: 'Debug Logs & Analyzer', path: '/debug-logs' },
      { link: 'Scratch Orgs', path: '/scratch-orgs' },
      { link: 'Setup Audit Trail', path: '/setup-audit-trail' },
      { link: 'Export Object Metadata', path: '/object-export' },
      { link: 'Salesforce API', path: '/salesforce-api' },
      { link: 'Platform Events', path: '/platform-event-monitor' },
    ],
  },
];

test.describe('Home Page', () => {
  test(`Should use card to go to page from card`, async ({ page }) => {
    for (const { cardTitle, items } of testCases) {
      for (const item of items) {
        await page.goto('/app');
        const card = page
          .getByTestId('content')
          .locator('div')
          .filter({ has: page.getByRole('heading', { name: cardTitle }) })
          .nth(2);

        expect(card.getByRole('link', { name: item.link })).toBeTruthy();

        await card.getByRole('link', { name: item.link, exact: true }).click();
        await page.waitForURL(`**${item.path}`);
      }
    }
  });
});

test.describe('Navbar navigation', () => {
  test(`Should use card to go to page from nav bar`, async ({ page }) => {
    for (const { items, menu } of testCases) {
      for (const item of items) {
        await page.goto('/app');

        // eslint-disable-next-line playwright/no-conditional-in-test
        if (items.length === 1) {
          // Single-item entries render as a plain navigation <a> (role="link"); only dropdown menus expose role="menu"/"menuitem"
          await page.getByTestId('header').getByRole('link', { name: menu }).click();
        } else {
          await page.getByTestId('header').getByRole('button', { name: menu, exact: true }).click();
        }

        // eslint-disable-next-line playwright/no-conditional-in-test
        if (items.length > 1) {
          // eslint-disable-next-line playwright/no-conditional-expect
          expect(page.getByRole('menuitemcheckbox', { name: item.link }).first()).toBeTruthy();
          await page.getByRole('menuitemcheckbox', { name: item.link }).first().click();
        }

        await page.waitForURL(`**${item.path}`);
      }
    }
  });
});
