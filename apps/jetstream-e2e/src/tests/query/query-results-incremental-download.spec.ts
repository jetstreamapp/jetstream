import { ENV, prisma } from '@jetstream/api-config';
import { Page } from '@playwright/test';
import { expect, test } from '../../fixtures/fixtures';

// The app's service worker would otherwise answer requests before they can be intercepted
test.use({ serviceWorkers: 'block' });
// One worker, because the flag is turned on and off for a user every worker shares
test.describe.configure({ mode: 'default' });

const SAVED_FILE_NAME = 'incremental-download.csv';
const TOTAL_RECORDS = 5000;
const FLAG_KEY = 'incremental-csv-download';

let priorOverride: { enabled: boolean } | null = null;

async function getExampleUserId() {
  const { id } = await prisma.user.findFirstOrThrow({ where: { email: ENV.EXAMPLE_USER.email }, select: { id: true } });
  return id;
}

// The web client verifies the signature on the flags, so they can only be turned on the way a rollout would
test.beforeAll(async () => {
  const userId = await getExampleUserId();
  const where = { uniqueFeatureFlagUser: { key: FLAG_KEY, userId } };
  priorOverride = await prisma.featureFlagOverride.findUnique({ where, select: { enabled: true } });
  await prisma.featureFlagOverride.upsert({
    where,
    create: { key: FLAG_KEY, userId, enabled: true },
    update: { enabled: true },
  });
});

test.afterAll(async () => {
  const where = { key: FLAG_KEY, userId: await getExampleUserId() };
  // The run shares the dev database by default, where the developer may have an override of their own
  if (priorOverride) {
    await prisma.featureFlagOverride.updateMany({ where, data: { enabled: priorOverride.enabled } });
  } else {
    await prisma.featureFlagOverride.deleteMany({ where });
  }
});

function buildRecords(start: number, count: number) {
  return Array.from({ length: count }, (_, i) => {
    const id = `001FAKE${String(start + i).padStart(11, '0')}`;
    return {
      attributes: { type: 'Account', url: `/services/data/v66.0/sobjects/Account/${id}` },
      Id: id,
      Name: `Fake "account", ${start + i}`,
    };
  });
}

/** Makes the query look like the first of three pages, so the download does not depend on how many records the test org has */
async function fakePaginatedQuery(page: Page, { queryMoreStatus = 200 } = {}) {
  await page.route('**/api/query?**', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    Object.assign(body.data.queryResults, {
      records: buildRecords(0, 2000),
      totalSize: TOTAL_RECORDS,
      done: false,
      nextRecordsUrl: 'fake-cursor-2000',
    });
    await route.fulfill({ response, json: body });
  });

  await page.route('**/api/query-more?**', async (route) => {
    if (queryMoreStatus !== 200) {
      await route.fulfill({ status: queryMoreStatus, json: { error: true, message: 'invalid query locator' } });
      return;
    }
    const start = Number(new URL(route.request().url()).searchParams.get('nextRecordsUrl')?.replace('fake-cursor-', ''));
    const end = Math.min(start + 2000, TOTAL_RECORDS);
    const done = end === TOTAL_RECORDS;
    await route.fulfill({
      json: {
        data: {
          queryResults: {
            done,
            nextRecordsUrl: done ? undefined : `fake-cursor-${end}`,
            records: buildRecords(start, end - start),
            totalSize: TOTAL_RECORDS,
          },
        },
      },
    });
  });

  // The native picker cannot be driven by a test, but the file it returns is a real one from the browser
  await page.addInitScript((fileName) => {
    Object.assign(window, {
      showSaveFilePicker: async () => (await navigator.storage.getDirectory()).getFileHandle(fileName, { create: true }),
    });
  }, SAVED_FILE_NAME);
}

function readSavedFile(page: Page) {
  return page.evaluate(async (fileName) => {
    const root = await navigator.storage.getDirectory();
    return (await (await root.getFileHandle(fileName)).getFile()).text();
  }, SAVED_FILE_NAME);
}

function hasSavedFile(page: Page) {
  return page.evaluate(async (fileName) => {
    const root = await navigator.storage.getDirectory();
    return root.getFileHandle(fileName).then(
      () => true,
      () => false,
    );
  }, SAVED_FILE_NAME);
}

async function downloadAllRecords(page: Page, formatLabel = 'CSV') {
  await page.getByRole('button', { name: 'Download', exact: true }).click();
  const modal = page.getByTestId('record-download-modal');
  await modal.getByText(/All records/).click();
  await modal.getByText(formatLabel, { exact: true }).click();
  await modal.getByRole('button', { name: 'Download', exact: true }).click();
}

test.describe('QUERY RESULTS - incremental CSV download', () => {
  test('writes every record to the chosen file', async ({ page, queryPage }) => {
    await fakePaginatedQuery(page);
    await page.goto('/app');
    await queryPage.gotoResults('SELECT Id, Name FROM Account');

    await downloadAllRecords(page);

    await expect(page.getByText('Records downloaded successfully.')).toBeVisible();
    const content = await readSavedFile(page);
    const lines = content.split('\r\n');
    expect(lines).toHaveLength(TOTAL_RECORDS + 1);
    expect(lines[0]).toBe('"Id","Name"');
    expect(lines[1]).toBe('"001FAKE00000000000","Fake ""account"", 0"');
    expect(lines[TOTAL_RECORDS]).toBe('"001FAKE00000004999","Fake ""account"", 4999"');
  });

  test('writes every record to the chosen file as JSON', async ({ page, queryPage }) => {
    await fakePaginatedQuery(page);
    await page.goto('/app');
    await queryPage.gotoResults('SELECT Id, Name FROM Account');

    await downloadAllRecords(page, 'JSON');

    await expect(page.getByText('Records downloaded successfully.')).toBeVisible();
    const records = JSON.parse(await readSavedFile(page));
    expect(records).toHaveLength(TOTAL_RECORDS);
    expect(records[TOTAL_RECORDS - 1].Id).toBe('001FAKE00000004999');
  });

  test('writes a workbook to the chosen file as Excel', async ({ page, queryPage }) => {
    await fakePaginatedQuery(page);
    await page.goto('/app');
    await queryPage.gotoResults('SELECT Id, Name FROM Account');

    await downloadAllRecords(page, 'Excel');

    await expect(page.getByText('Records downloaded successfully.')).toBeVisible();
    // The content is compared against the buffered export by the unit tests, this proves the browser wrote a zip package
    expect((await readSavedFile(page)).startsWith('PK')).toBe(true);
  });

  test('leaves no file behind when the query cursor has expired', async ({ page, queryPage }) => {
    await fakePaginatedQuery(page, { queryMoreStatus: 400 });
    await page.goto('/app');
    await queryPage.gotoResults('SELECT Id, Name FROM Account');

    await downloadAllRecords(page);

    await expect(page.getByText('invalid query locator').first()).toBeVisible();
    // Like the native picker, the fake one creates an empty file before the download starts
    await expect.poll(() => hasSavedFile(page)).toBe(false);
  });
});
