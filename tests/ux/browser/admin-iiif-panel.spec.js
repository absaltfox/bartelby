'use strict';

// Browser check for #129 (intent 261220-iiif-images-panel, FR6.3; audit FR10):
// on admin Collections the "IIIF source" button opens the IIIF panel with its
// connect form, Cancel closes it, and a #iiif-<id> link opens it on load. Runs
// in both Playwright projects (desktop and Pixel 7) and fails on any console
// error. Uses the administrator and the "Playwright Manage Collection" that
// tests/ux/start-server.js seeds; logins are rate-limited, so it signs in once.

const { test, expect } = require('@playwright/test');

const USERNAME = 'playwrightadmin';
const PASSWORD = 'pw-abcdefgh99!';
const COLLECTION_NAME = 'Playwright Manage Collection';

let sharedPage;
let consoleErrors = [];

function watchConsole(page) {
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => {
    consoleErrors.push(error.message);
  });
}

async function signIn(page) {
  await page.goto('/login');
  await page.getByLabel('Username', { exact: true }).fill(USERNAME);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await Promise.all([
    page.waitForURL((url) => !url.pathname.startsWith('/login')),
    page.getByRole('button', { name: /sign in/i }).click()
  ]);
}

async function collectionRow(page) {
  const row = page.locator('.collection-row', { hasText: COLLECTION_NAME });
  await expect(row).toHaveCount(1);
  const id = (await row.getAttribute('id')).replace('collection-', '');
  return { row, id };
}

test.beforeAll(async ({ browser }) => {
  sharedPage = await browser.newPage();
  watchConsole(sharedPage);
  await signIn(sharedPage);
});

test.beforeEach(() => {
  consoleErrors = [];
});

test.afterEach(() => {
  expect(consoleErrors).toEqual([]);
});

test.afterAll(async () => {
  if (sharedPage) await sharedPage.close();
});

test('the IIIF source button opens the panel with its connect form, and Cancel closes it', async () => {
  const page = sharedPage;
  await page.goto('/admin/collections');
  const { row, id } = await collectionRow(page);
  const panel = page.locator(`#iiif-${id}`);

  await expect(panel).toBeHidden();
  await row.getByTestId('collection-iiif-toggle').click();
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('iiif-connect-form')).toBeVisible();
  await expect(panel.getByLabel('UBC collection identifier *')).toBeVisible();

  await panel.getByTestId('collection-iiif-cancel').click();
  await expect(panel).toBeHidden();
});

test('a #iiif-<id> link opens the IIIF panel on load', async () => {
  const page = sharedPage;
  await page.goto('/admin/collections');
  const { id } = await collectionRow(page);

  // Leave the page first, so the hash load is a fresh page load that runs the
  // panel hash routing, not a same-document hash change.
  await page.goto('/admin');
  await page.goto(`/admin/collections#iiif-${id}`);
  const panel = page.locator(`#iiif-${id}`);
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('iiif-connect-form')).toBeVisible();
});
