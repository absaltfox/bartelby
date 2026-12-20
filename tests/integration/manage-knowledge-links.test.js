'use strict';

/**
 * Regression test for #125 FR8 (review R-08): every link on a manage
 * knowledge page leads somewhere a collection manager can open.
 *
 * As the manager of collection A, with at least one item of each kind
 * seeded, render every manage knowledge page and collect every `href`, form
 * `action` and `formaction` (relative ones resolved against the page URL),
 * every `data-*` value starting with `/`, and every `/`-prefixed string in
 * each `application/json` configuration block.
 *
 * Review R-01 tightened the checks:
 * - no collected URL may be an `/admin/` URL;
 * - every collected `/manage/` GET URL must answer 200 or a redirect (3xx),
 *   not merely "something other than 404";
 * - every config-block URL and form action must sit under this collection's
 *   `/manage/collections/<id>/knowledge` prefix, or on the short named
 *   allow-list of shared non-admin paths below.
 * A page that yields no URLs fails, so the test cannot pass by finding
 * nothing.
 */

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret-for-jest-only-32ch';
process.env.DISABLE_BACKGROUND_WORKER = '1';
process.env.DATABASE_DRIVER = 'sqljs';
process.env.STORAGE_DRIVER = 'local';
process.env.BOOTSTRAP_ADMIN_TOKEN = 'test-bootstrap-token-for-jest';

const cheerio = require('cheerio');
const { bootApp, seedWorkbench, loginAgent } = require('../helpers/manage-knowledge-fixture');

const PAGES = [
  { name: 'dashboard', suffix: '' },
  { name: 'review', suffix: '/review-extractions' },
  { name: 'suggestions', suffix: '/authorities/suggestions' },
  { name: 'entities', suffix: '/entities' },
  { name: 'authorities', suffix: '/authorities' },
  { name: 'phrase targets', suffix: '/sentiment/phrase-targets' }
];

// Shared, non-admin paths a manage page may legitimately configure or post
// to outside its own collection prefix. Keep this list short and named; an
// entry here is a reviewed exception, not a wildcard.
const SHARED_PATH_ALLOW_LIST = [
  // Site-wide sign-out form in the layout header.
  { name: 'logout', test: (path) => path === '/logout' },
  // Site-wide search form in the layout header (views/partials/header.ejs).
  { name: 'site search', test: (path) => path === '/search' },
  // Public entity pages: the manage link base for entities (plan Step 8,
  // `entityHrefBase: '/entities/'`).
  { name: 'public entity pages', test: (path) => path === '/entities/' || /^\/entities\/\d+$/.test(path) }
];

// Resolves a raw attribute value against the page URL. Returns the
// path + query for a same-origin URL, or null for anything else (external
// links, mailto:, javascript:, in-page anchors).
const ORIGIN = 'http://bartelby.test';
function resolveUrl(raw, pagePath) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.startsWith('#')) return null;
  let resolved;
  try { resolved = new URL(value, ORIGIN + pagePath); } catch (_) { return null; }
  if (resolved.origin !== ORIGIN) return null;
  return resolved.pathname + resolved.search;
}

function collectJsonStrings(value, out) {
  if (typeof value === 'string') {
    if (value.startsWith('/')) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item) => collectJsonStrings(item, out));
    return;
  }
  if (value && typeof value === 'object') {
    Object.values(value).forEach((item) => collectJsonStrings(item, out));
  }
}

// Returns [{ url, method, source }] for every URL the page renders or
// configures. `source` is 'link', 'form', 'data' or 'config'.
function collectUrls(html, pagePath) {
  const $ = cheerio.load(html);
  const urls = [];
  $('[href]').each((_, el) => {
    // Static assets (stylesheets, icons) are not navigation targets.
    if (el.tagName === 'link') return;
    const url = resolveUrl($(el).attr('href'), pagePath);
    if (url) urls.push({ url, method: 'GET', source: 'link' });
  });
  $('form').each((_, el) => {
    const method = String($(el).attr('method') || 'GET').toUpperCase();
    // A form with no action posts to the page itself.
    const raw = $(el).attr('action');
    const url = resolveUrl(raw === undefined || raw === '' ? pagePath : raw, pagePath);
    if (url) urls.push({ url, method, source: 'form' });
  });
  $('[formaction]').each((_, el) => {
    const url = resolveUrl($(el).attr('formaction'), pagePath);
    if (url) urls.push({ url, method: 'POST', source: 'form' });
  });
  $('*').each((_, el) => {
    Object.entries(el.attribs || {}).forEach(([name, value]) => {
      if (name.startsWith('data-') && typeof value === 'string' && value.startsWith('/')) {
        urls.push({ url: value, method: 'GET', source: 'data' });
      }
    });
  });
  $('script[type="application/json"]').each((_, el) => {
    let parsed = null;
    try { parsed = JSON.parse($(el).text()); } catch (_) { parsed = null; }
    const strings = [];
    collectJsonStrings(parsed, strings);
    // JSON config URLs are fetched by page scripts; most are POST endpoints,
    // so they are checked by prefix rather than requested.
    strings.forEach((url) => urls.push({ url, method: 'CONFIG', source: 'config' }));
  });
  return urls;
}

function isAdminUrl(url) {
  return url === '/admin' || url.startsWith('/admin/') || url.startsWith('/admin?');
}

// True when `url` is under this collection's manage knowledge prefix, or on
// the named shared allow-list.
function isAllowedTarget(url, collectionPrefix) {
  const path = url.split('?')[0];
  if (path === collectionPrefix || path.startsWith(collectionPrefix + '/')) return true;
  return SHARED_PATH_ALLOW_LIST.some((entry) => entry.test(path));
}

describe('manage knowledge page links (FR8)', () => {
  let db;
  let fx;
  let managerA;
  let collectionPrefix;
  let pendingOnly;
  let approvedSuggestion;
  const collected = {};
  const pageHtml = {};

  beforeAll(async () => {
    ({ db } = await bootApp());
    const { app } = require('../../server');
    fx = await seedWorkbench(db, { label: 'links' });
    const mA = await fx.makeUser('mgr-a', [[fx.collectionA, 'manager']]);
    managerA = await loginAgent(app, mA.username);

    // At least one item of each kind in A, so every list renders rows.
    // A pending-only entity: its public page answers 403 to the manager
    // (routes/entities.js visibility gate), so the manage Entities page must
    // not link it (Build and Test loop-back 1). The suggestion's entity has an
    // approved citation in A, so it keeps its public link.
    pendingOnly = await fx.makeCitation({ doc: 'A' });
    await fx.makeRelationshipCitation({ doc: 'A' });
    approvedSuggestion = await fx.makeSuggestion({ doc: 'A' });
    await fx.makeAuthorityWithMembers({ memberDocs: [['A']] });
    await fx.makeAuthorityWithMembers({ memberDocs: [['A']] });
    await fx.makePhraseAnnotation(`the lighthouse ${fx.next()}`, 'A');

    collectionPrefix = fx.manageUrl(fx.collectionA);
    for (const page of PAGES) {
      const pagePath = fx.manageUrl(fx.collectionA, page.suffix);
      const res = await managerA.get(pagePath);
      expect(res.status).toBe(200);
      pageHtml[page.name] = res.text;
      collected[page.name] = collectUrls(res.text, pagePath);
    }
  }, 120_000);

  it('renders no /admin/ URL on any manage knowledge page', () => {
    const offenders = [];
    for (const page of PAGES) {
      const urls = collected[page.name];
      expect(urls.length).toBeGreaterThan(0);
      urls
        .filter((entry) => isAdminUrl(entry.url))
        .forEach((entry) => offenders.push(`${page.name}: ${entry.method} ${entry.url}`));
    }
    expect(offenders).toEqual([]);
  });

  it('keeps every config-block URL and form action under the collection prefix or the shared allow-list', () => {
    const offenders = [];
    let checked = 0;
    for (const page of PAGES) {
      const urls = collected[page.name];
      expect(urls.length).toBeGreaterThan(0);
      urls
        .filter((entry) => entry.source === 'config' || entry.source === 'form')
        .forEach((entry) => {
          checked += 1;
          if (!isAllowedTarget(entry.url, collectionPrefix)) {
            offenders.push(`${page.name}: ${entry.source} ${entry.method} ${entry.url}`);
          }
        });
    }
    expect(checked).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  it('answers every collected /manage/ GET URL with 200 or a redirect', async () => {
    const seen = new Set();
    const broken = [];
    for (const page of PAGES) {
      const urls = collected[page.name];
      expect(urls.length).toBeGreaterThan(0);
      for (const entry of urls) {
        if (entry.method !== 'GET') continue;
        if (!entry.url.startsWith('/manage/')) continue;
        if (seen.has(entry.url)) continue;
        seen.add(entry.url);
        const res = await managerA.get(entry.url).set('Accept', 'text/html').redirects(0);
        const ok = res.status === 200 || (res.status >= 300 && res.status < 400);
        if (!ok) broken.push(`${page.name}: ${entry.url} -> ${res.status}`);
      }
    }
    expect(seen.size).toBeGreaterThan(0);
    expect(broken).toEqual([]);
  }, 60_000);

  // Review finding R-05: the public entity pages are on the shared allow-list,
  // so the /manage/ walk above skips them. Request each one as the manager, so
  // a broken entity link on a manage page fails here too.
  it('answers every collected public entity link with 200 or a redirect', async () => {
    const seen = new Set();
    const broken = [];
    for (const page of PAGES) {
      for (const entry of collected[page.name]) {
        if (entry.method !== 'GET') continue;
        const path = entry.url.split('?')[0];
        if (!/^\/entities\/\d+$/.test(path)) continue;
        if (seen.has(entry.url)) continue;
        seen.add(entry.url);
        const res = await managerA.get(entry.url).set('Accept', 'text/html').redirects(0);
        const ok = res.status === 200 || (res.status >= 300 && res.status < 400);
        if (!ok) broken.push(`${page.name}: ${entry.url} -> ${res.status}`);
      }
    }
    expect(seen.size).toBeGreaterThan(0);
    expect(broken).toEqual([]);
  }, 60_000);

  // Build and Test loop-back 1 (R-05): an entity whose evidence in this
  // collection is all pending has no public page the manager can open, so the
  // manage Entities page shows its name unlinked with a muted note, while an
  // entity with an approved citation in the collection keeps its link.
  it('shows a pending-only entity on the manage Entities page without a public link', () => {
    const $ = cheerio.load(pageHtml.entities);
    const rowFor = (name) => $('tr').filter((_, el) => $(el).text().includes(name)).first();

    const pendingRow = rowFor(pendingOnly.name);
    expect(pendingRow.length).toBe(1);
    expect(pendingRow.find(`a[href="/entities/${pendingOnly.entityId}"]`).length).toBe(0);
    expect(pendingRow.find('a[href^="/entities/"]').length).toBe(0);
    expect(pendingRow.find('[data-entity-no-public-page]').text()).toContain('No approved evidence yet');
    expect($(`a[href="/entities/${pendingOnly.entityId}"]`).length).toBe(0);

    const linked = $(`a[href="/entities/${approvedSuggestion.entityId}"]`);
    expect(linked.length).toBeGreaterThan(0);
    expect(linked.closest('tr').find('[data-entity-no-public-page]').length).toBe(0);
  });
});
