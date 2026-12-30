'use strict';

// Live IIIF import status on admin Collections (#129; intent
// 261220-iiif-images-panel, FR8.1–FR8.3). Runs the real
// public/js/admin-iiif-status.js, with the real public/js/poll-scheduler.js it
// polls through (docs/ui-template-standards.md "Polling"), in a vm context
// with a hand-made DOM, Jest fake timers and a stubbed fetch.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const JS = path.join(__dirname, '../../public/js');
const SCHEDULER = fs.readFileSync(path.join(JS, 'poll-scheduler.js'), 'utf8');
const SCRIPT_PATH = path.join(JS, 'admin-iiif-status.js');

// ── A tiny DOM: elements with attributes, classes, text and children, and a
// querySelector that understands `[attr]` and `[attr="value"]`. ─────────────
function el(attrs, children, text) {
  const classes = new Set(String((attrs && attrs.class) || '').split(/\s+/).filter(Boolean));
  const node = {
    attrs: Object.assign({}, attrs),
    children: children || [],
    textContent: text || '',
    className: (attrs && attrs.class) || '',
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      contains(c) { return classes.has(c); },
      toggle(c, force) {
        const on = force === undefined ? !classes.has(c) : !!force;
        if (on) classes.add(c); else classes.delete(c);
        return on;
      }
    },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
    querySelectorAll(selector) {
      const match = /^\[([a-z-]+)(?:="([^"]*)")?\]$/.exec(selector);
      const out = [];
      (function walk(n) {
        n.children.forEach((child) => {
          if (match && child.hasAttribute(match[1]) && (match[2] === undefined || child.getAttribute(match[1]) === match[2])) {
            out.push(child);
          }
          walk(child);
        });
      })(this);
      return out;
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  };
  return node;
}

function isHidden(node) {
  return node.classList.contains('is-hidden');
}

function buildPage({ status = 'running', imported = 1, total = 3, panelOpen = false, checkStatus = '' } = {}) {
  const badge = el({ 'data-iiif-status-badge': '', class: `iiif-source-status iiif-source-status-${status}` }, [], status);
  const count = el({ 'data-iiif-status-count': '' }, [], `${imported} of ${total} imported`);
  const skipped = el({ 'data-iiif-status-skipped': '', class: 'muted is-hidden' }, [], '0 skipped (unavailable at UBC)');
  const checkBadge = el({ 'data-iiif-check-badge': '', class: `iiif-source-status iiif-source-status-${checkStatus || 'none'}` }, [], checkStatus);
  const checkDetail = el({ 'data-iiif-check-detail': '' }, [], '');
  const checkSummary = el(
    { 'data-iiif-check-summary': '', class: checkStatus ? 'field-hint' : 'field-hint is-hidden' },
    [checkBadge, checkDetail]
  );
  const resync = el({ 'data-iiif-resync-form': '', class: 'inline-form is-hidden' });
  const checkForm = el({ 'data-iiif-check-form': '', class: 'inline-form is-hidden' });
  const source = el(
    { 'data-iiif-source-id': '5', 'data-iiif-status': status, 'data-iiif-check-status': checkStatus },
    [badge, count, skipped, checkSummary, resync, checkForm]
  );
  const transcribe = el({ 'data-iiif-transcribe': '', class: 'inline-form is-hidden' });
  const paused = el({ 'data-iiif-status-paused': '', class: 'field-hint is-hidden' }, [], 'Status updates paused. Reload to refresh.');
  const panel = el({ id: 'iiif-7', class: panelOpen ? 'collection-edit-form' : 'collection-edit-form is-hidden' }, [source, transcribe, paused]);
  const config = {
    textContent: JSON.stringify({
      sources: {
        5: {
          collectionId: 7,
          statusUrl: '/admin/collections/7/iiif/5/status',
          resyncUrl: '/admin/collections/7/iiif/5/resync',
          checkUrl: '/admin/collections/7/iiif/5/check'
        }
      }
    })
  };
  return {
    badge, count, skipped, checkSummary, checkBadge, checkDetail, resync, checkForm,
    source, transcribe, paused, panel, config
  };
}

function boot(page) {
  const listeners = {};
  const document = {
    visibilityState: 'visible',
    getElementById(id) {
      if (id === 'iiif-status-config') return page.config;
      if (id === 'iiif-7') return page.panel;
      return null;
    },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    dispatch(type, detail) { (listeners[type] || []).slice().forEach((fn) => fn({ type, detail })); }
  };
  const fetch = jest.fn();
  const context = vm.createContext({
    document,
    fetch: (...args) => fetch(...args),
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (...args) => clearTimeout(...args),
    console,
    JSON
  });
  context.window = context;
  vm.runInContext(SCHEDULER, context, { filename: 'public/js/poll-scheduler.js' });
  vm.runInContext(fs.readFileSync(SCRIPT_PATH, 'utf8'), context, { filename: 'public/js/admin-iiif-status.js' });

  function setPanel(open) {
    page.panel.classList.toggle('is-hidden', !open);
    document.dispatch('collection-panel-change', { panelId: 'iiif-7', open });
  }

  return { document, fetch, setPanel };
}

function okResponse(payload) {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
}

describe('admin-iiif-status.js', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('polls the configured status URL every 5 seconds only once the panel opens (FR8.1, FR8.3)', async () => {
    const page = buildPage();
    const { fetch, setPanel } = boot(page);
    fetch.mockImplementation(() => okResponse({ id: 5, status: 'running', manifests_imported: 1, manifests_total: 3 }));

    await jest.advanceTimersByTimeAsync(10000);
    expect(fetch).not.toHaveBeenCalled();

    setPanel(true);
    await jest.advanceTimersByTimeAsync(4999);
    expect(fetch).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('/admin/collections/7/iiif/5/status');
    expect(fetch.mock.calls[0][1].headers.Accept).toBe('application/json');
    await jest.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test('starts at once when the panel is already open (a #iiif-<id> link)', async () => {
    const page = buildPage({ panelOpen: true });
    const { fetch } = boot(page);
    fetch.mockImplementation(() => okResponse({ id: 5, status: 'running', manifests_imported: 1, manifests_total: 3 }));
    await jest.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('updates the badge, the count and the transcribe control (FR8.1)', async () => {
    const page = buildPage({ status: 'queued', imported: 0, total: 0 });
    const { fetch, setPanel } = boot(page);
    fetch.mockImplementation(() => okResponse({ id: 5, status: 'running', manifests_imported: 2, manifests_total: 3 }));
    setPanel(true);
    expect(isHidden(page.transcribe)).toBe(true);
    await jest.advanceTimersByTimeAsync(5000);
    expect(page.badge.textContent).toBe('running');
    expect(page.badge.className).toBe('iiif-source-status iiif-source-status-running');
    expect(page.count.textContent).toBe('2 of 3 imported');
    expect(isHidden(page.transcribe)).toBe(false);
    expect(isHidden(page.resync)).toBe(true);
  });

  test('stops once the source is done and shows Re-sync (FR8.1, FR8.2)', async () => {
    const page = buildPage();
    const { fetch, setPanel } = boot(page);
    fetch.mockImplementation(() => okResponse({ id: 5, status: 'done', manifests_imported: 3, manifests_total: 3 }));
    setPanel(true);
    await jest.advanceTimersByTimeAsync(5000);
    expect(page.badge.textContent).toBe('done');
    expect(isHidden(page.resync)).toBe(false);
    await jest.advanceTimersByTimeAsync(20000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('stops when the panel closes (FR8.2)', async () => {
    const page = buildPage();
    const { fetch, setPanel } = boot(page);
    fetch.mockImplementation(() => okResponse({ id: 5, status: 'running', manifests_imported: 1, manifests_total: 3 }));
    setPanel(true);
    await jest.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenCalledTimes(1);
    setPanel(false);
    await jest.advanceTimersByTimeAsync(20000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('pauses while the page is hidden and resumes when it is visible again (FR8.2)', async () => {
    const page = buildPage();
    const { document, fetch, setPanel } = boot(page);
    fetch.mockImplementation(() => okResponse({ id: 5, status: 'running', manifests_imported: 1, manifests_total: 3 }));
    setPanel(true);
    document.visibilityState = 'hidden';
    document.dispatch('visibilitychange');
    await jest.advanceTimersByTimeAsync(20000);
    expect(fetch).not.toHaveBeenCalled();
    document.visibilityState = 'visible';
    document.dispatch('visibilitychange');
    await jest.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('three failed polls in a row show the paused note, stop, and keep the last status (FR8.2)', async () => {
    const page = buildPage();
    const { fetch, setPanel } = boot(page);
    fetch.mockImplementation(() => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) }));
    setPanel(true);
    await jest.advanceTimersByTimeAsync(10000);
    expect(isHidden(page.paused)).toBe(true);
    await jest.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(isHidden(page.paused)).toBe(false);
    expect(page.paused.textContent).toBe('Status updates paused. Reload to refresh.');
    expect(page.badge.textContent).toBe('running');
    await jest.advanceTimersByTimeAsync(20000);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  // UBC repository move (intent 261221-ubc-dams-migration, FR4.3, FR5.1, FR5.4).
  test('renders the skipped note and the last check summary from the status JSON', async () => {
    const page = buildPage();
    const { fetch, setPanel } = boot(page);
    fetch.mockImplementation(() => okResponse({
      id: 5, status: 'done', manifests_imported: 7, manifests_total: 9, items_skipped: 2,
      check_status: 'done', last_checked_at: '2026-12-22 10:00:00',
      check_counts: { dspace: 4, contentdm: 1, moved_repaired: 2, unavailable: 1, not_checked: 0, needs_review: 0 }
    }));
    setPanel(true);
    await jest.advanceTimersByTimeAsync(5000);

    expect(page.count.textContent).toBe('7 of 9 imported');
    expect(isHidden(page.skipped)).toBe(false);
    expect(page.skipped.textContent).toBe('2 skipped (unavailable at UBC)');
    expect(isHidden(page.checkSummary)).toBe(false);
    expect(page.checkBadge.textContent).toBe('done');
    expect(page.checkBadge.className).toBe('iiif-source-status iiif-source-status-done');
    expect(page.checkDetail.textContent).toBe(
      'Last checked 2026-12-22: 4 in DSpace, 1 in CONTENTdm, 2 moved and repaired, 0 need review, 1 unavailable, 0 not checked'
    );
    // Both idle: Re-sync and Check repository are offered.
    expect(isHidden(page.resync)).toBe(false);
    expect(isHidden(page.checkForm)).toBe(false);
    expect(page.checkForm.getAttribute('action')).toBe('/admin/collections/7/iiif/5/check');
  });

  test('keeps the skipped note hidden at 0', async () => {
    const page = buildPage();
    const { fetch, setPanel } = boot(page);
    fetch.mockImplementation(() => okResponse({ id: 5, status: 'done', manifests_imported: 3, manifests_total: 3, items_skipped: 0 }));
    setPanel(true);
    await jest.advanceTimersByTimeAsync(5000);
    expect(isHidden(page.skipped)).toBe(true);
    expect(isHidden(page.checkSummary)).toBe(true);
  });

  test('keeps polling while a check is queued or running, with Re-sync and Check hidden, then stops', async () => {
    const page = buildPage({ status: 'done', checkStatus: 'queued' });
    const { fetch, setPanel } = boot(page);
    fetch.mockImplementation(() => okResponse({ id: 5, status: 'done', manifests_imported: 3, manifests_total: 3, check_status: 'running' }));
    setPanel(true);

    await jest.advanceTimersByTimeAsync(10000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(page.checkBadge.textContent).toBe('running');
    expect(isHidden(page.checkSummary)).toBe(false);
    expect(isHidden(page.resync)).toBe(true);
    expect(isHidden(page.checkForm)).toBe(true);

    fetch.mockImplementation(() => okResponse({
      id: 5, status: 'done', manifests_imported: 3, manifests_total: 3, check_status: 'done',
      last_checked_at: '2026-12-22 11:00:00', check_counts: { dspace: 3 }
    }));
    await jest.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(isHidden(page.resync)).toBe(false);
    expect(isHidden(page.checkForm)).toBe(false);
    await jest.advanceTimersByTimeAsync(20000);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  test('shows a failed check with its error', async () => {
    const page = buildPage({ status: 'done', checkStatus: 'running' });
    const { fetch, setPanel } = boot(page);
    fetch.mockImplementation(() => okResponse({
      id: 5, status: 'done', manifests_imported: 3, manifests_total: 3, check_status: 'failed', check_error: 'database is locked'
    }));
    setPanel(true);
    await jest.advanceTimersByTimeAsync(5000);
    expect(page.checkBadge.textContent).toBe('failed');
    expect(page.checkDetail.textContent).toBe('Error: database is locked');
    expect(isHidden(page.checkForm)).toBe(false);
  });

  test('a successful poll resets the failure count', async () => {
    const page = buildPage();
    const { fetch, setPanel } = boot(page);
    const fail = () => Promise.reject(new Error('network'));
    const ok = () => okResponse({ id: 5, status: 'running', manifests_imported: 1, manifests_total: 3 });
    [fail, fail, ok, fail, fail].forEach((impl) => fetch.mockImplementationOnce(impl));
    fetch.mockImplementation(ok);
    setPanel(true);
    await jest.advanceTimersByTimeAsync(30000);
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(isHidden(page.paused)).toBe(true);
  });
});
