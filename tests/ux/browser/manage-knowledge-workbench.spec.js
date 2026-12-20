'use strict';

// The manage knowledge workbench as a collection manager, in a real browser
// (#125, #126; B2 Build and Test). The integration suites check the rendered
// pages and routes in Node; this spec checks that the shared page scripts
// (review-extractions.js, review-extractions-bulk.js,
// admin-authority-suggestions.js, typeahead-picker.js) work on the manage
// pages from their page-config URLs, with no request to /admin/ and no
// console errors (docs/ui-template-standards.md "Shared knowledge page
// scripts take URLs from page configuration").
//
// The fixture is seeded by tests/ux/start-server.js
// (seedManageKnowledgeBrowserFixture). Both browser projects run against the
// same server, so each test acts on whatever pending rows remain.

const { test, expect } = require('@playwright/test');

const USERNAME = 'playwrightmanager';
const PASSWORD = 'pw-manager-abc99!';

let sharedPage;
let knowledgeUrl;
let consoleErrors = [];
let adminRequests = [];

function watchPage(page) {
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => {
    consoleErrors.push(error.message);
  });
  page.on('request', (req) => {
    const { pathname } = new URL(req.url());
    if (pathname.startsWith('/admin/')) adminRequests.push(`${req.method()} ${pathname}`);
  });
  // Bulk approve and reject ask through window.confirm.
  page.on('dialog', (dialog) => dialog.accept());
}

async function loginAsManager(page) {
  await page.goto('/login');
  await page.getByLabel('Username', { exact: true }).fill(USERNAME);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await Promise.all([
    page.waitForURL((url) => !url.pathname.startsWith('/login')),
    page.getByRole('button', { name: /sign in/i }).click()
  ]);
}

async function findManagedCollectionId(page) {
  await page.goto('/manage');
  const html = await page.content();
  const match = html.match(/\/manage\/collections\/(\d+)\//);
  expect(match, 'the manager sees their collection on /manage').not.toBeNull();
  return match[1];
}

test.beforeAll(async ({ browser }) => {
  sharedPage = await browser.newPage();
  watchPage(sharedPage);
  await loginAsManager(sharedPage);
  knowledgeUrl = `/manage/collections/${await findManagedCollectionId(sharedPage)}/knowledge`;
});

test.beforeEach(() => {
  consoleErrors = [];
  adminRequests = [];
});

test.afterEach(() => {
  expect(consoleErrors).toEqual([]);
  expect(adminRequests).toEqual([]);
});

test.afterAll(async () => {
  if (sharedPage) await sharedPage.close();
});

test('manage review cards show content and the preview modal opens and closes', async () => {
  const page = sharedPage;
  await page.goto(`${knowledgeUrl}/review-extractions`);

  const card = page.locator('[data-review-card]').first();
  await expect(card).toBeVisible();
  await expect(card.locator('.review-card-chip').first()).toHaveText(/\S/);
  await expect(card.locator('.review-extraction-claim h3')).toHaveText(/\S/);

  const trigger = card.locator('[data-review-preview-trigger]');
  await expect(trigger).toHaveAttribute('data-review-preview-url', /^\/manage\/collections\/\d+\/knowledge\//);
  await trigger.click();
  const modal = page.locator('#review-preview-modal');
  await expect(modal).toBeVisible();
  await expect(modal).toBeFocused();
  await expect(page.locator('#review-preview-transcript')).toContainText('Playwright Manage Archivist');

  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('approving one manage review card removes it and announces the result', async () => {
  const page = sharedPage;
  await page.goto(`${knowledgeUrl}/review-extractions`);

  const card = page.locator('[data-review-card]').first();
  const citationId = await card.getAttribute('data-citation-id');
  await card.locator('form[data-review-action="approve"] button[type="submit"]').click();

  await expect(page.locator(`[data-review-card][data-citation-id="${citationId}"]`)).toHaveCount(0);
  const live = page.locator('[data-review-live-message]');
  await expect(live).toBeVisible();
  await expect(live).toHaveClass(/alert-success/);
});

test('bulk delete on the manage review page confirms in the modal and removes the cards', async () => {
  const page = sharedPage;
  await page.goto(`${knowledgeUrl}/review-extractions`);

  const boxes = page.locator('.review-row-cb');
  const ids = [await boxes.nth(0).getAttribute('value'), await boxes.nth(1).getAttribute('value')];
  await boxes.nth(0).check();
  await boxes.nth(1).check();
  await expect(page.locator('#review-bulk-bar')).toBeVisible();
  await expect(page.locator('#review-selection-count')).toContainText('2 selected');

  await page.locator('#review-bulk-delete').click();
  const modal = page.getByTestId('review-bulk-delete-modal');
  await expect(modal).toBeVisible();
  await page.getByTestId('review-bulk-delete-confirm').click();

  for (const id of ids) {
    await expect(page.locator(`[data-review-card][data-citation-id="${id}"]`)).toHaveCount(0, { timeout: 10_000 });
  }
});

test('manage authority suggestions load their context and approve in place', async () => {
  const page = sharedPage;
  await page.goto(`${knowledgeUrl}/authorities/suggestions`);

  const cards = page.locator('.authority-suggestion-card[data-suggestion-id]');
  await expect(cards.first()).toBeVisible();
  await expect(
    page.locator('.authority-suggestion-card[data-context-pending="1"], .authority-suggestion-card[data-context-pending="loading"]')
  ).toHaveCount(0, { timeout: 10_000 });

  const suggestionId = await cards.first().getAttribute('data-suggestion-id');
  await cards.first().locator('button[data-action="approve"]').click();
  await expect(page.locator(`.authority-suggestion-card[data-suggestion-id="${suggestionId}"]`)).toHaveCount(0);
});

test('manage phrase targets promote forms post to manage URLs and the entity typeahead searches the collection', async () => {
  const page = sharedPage;
  await page.goto(`${knowledgeUrl}/sentiment/phrase-targets`);

  await expect(page.getByRole('button', { name: 'Suppress' })).toHaveCount(0);
  await page.locator('summary', { hasText: 'Promote playwright manage lighthouse' }).click();

  const forms = page.locator('form.phrase-target-action-form');
  for (const action of await forms.evaluateAll((els) => els.map((el) => el.getAttribute('action')))) {
    expect(action).toMatch(/^\/manage\/collections\/\d+\/knowledge\/sentiment\/phrase-targets\/promote(-existing)?$/);
  }

  const search = page.locator('.typeahead-picker-search').first();
  await search.fill('Playwright Manage Arch');
  await expect(page.locator('.typeahead-picker-result', { hasText: 'Playwright Manage Archivist' })).toBeVisible();
});
