// Live IIIF import status on admin Collections (#129; intent
// 261220-iiif-images-panel, FR8).
//
// While a collection's IIIF source panel is open and one of its sources is
// queued or running, polls each such source's status endpoint every 5 seconds
// and updates the status badge, the "N of M imported" count, the Re-sync form
// (shown once a source is done or failed) and the "Transcribe imported
// documents" control (shown once anything is imported).
//
// It stops when no source in the panel is queued or running, when the panel
// closes (confirm-actions.js announces this with `collection-panel-change`),
// or after three failed polls in a row, which shows the panel's
// "Status updates paused" note and keeps the last known status. Polling goes
// through PollScheduler, which does not fire while the page is hidden and
// resumes when it is visible again (docs/ui-template-standards.md "Polling").
//
// The poll URLs come from the page's #iiif-status-config JSON block, never
// from this file (CSP: no inline script; docs/ui-template-standards.md
// "Inline JSON for page scripts").
//
// UBC repository move (intent 261221-ubc-dams-migration, FR4.3, FR5.1, FR5.4):
// it also shows the sync's "N skipped (unavailable at UBC)" note and the
// repository check's status and counts, keeps polling while a check is queued
// or running, and offers Re-sync and Check repository only while both the
// sync and the check are idle (FR5.6).

(function() {
  var configEl = document.getElementById('iiif-status-config');
  if (!configEl || !window.PollScheduler) return;

  var config;
  try {
    config = JSON.parse(configEl.textContent || '{}');
  } catch (err) {
    return;
  }

  var POLL_INTERVAL_MS = 5000;
  var MAX_CONSECUTIVE_FAILURES = 3;
  var ACTIVE_STATUSES = { queued: true, running: true };
  var panels = {};

  function panelFor(collectionId) {
    return document.getElementById('iiif-' + collectionId);
  }

  function isPanelOpen(state) {
    var panel = panelFor(state.collectionId);
    return !!panel && !panel.classList.contains('is-hidden');
  }

  function setVisible(node, visible) {
    if (node) node.classList.toggle('is-hidden', !visible);
  }

  // A source needs polling while its sync or its repository check is active.
  function isActive(source) {
    return ACTIVE_STATUSES[source.status] === true || ACTIVE_STATUSES[source.checkStatus] === true;
  }

  function hasActiveSource(state) {
    return state.sourceIds.some(function(id) { return isActive(state.sources[id]); });
  }

  function safeStatus(value) {
    return /^[a-z_]+$/.test(String(value || '')) ? value : '';
  }

  function checkDetail(data) {
    if (data.check_status === 'failed') return 'Error: ' + (data.check_error || 'unknown error');
    var counts = data.check_counts;
    if (data.check_status !== 'done' || !counts || typeof counts !== 'object') return '';
    return 'Last checked ' + String(data.last_checked_at || '').slice(0, 10) + ': '
      + (Number(counts.dspace) || 0) + ' in DSpace, '
      + (Number(counts.contentdm) || 0) + ' in CONTENTdm, '
      + (Number(counts.moved_repaired) || 0) + ' moved and repaired, '
      + (Number(counts.needs_review) || 0) + ' need review, '
      + (Number(counts.unavailable) || 0) + ' unavailable, '
      + (Number(counts.not_checked) || 0) + ' not checked';
  }

  // Build one state per collection panel from the config and the markup.
  Object.keys(config.sources || {}).forEach(function(sourceId) {
    var entry = config.sources[sourceId];
    var collectionId = String(entry.collectionId);
    var panel = panelFor(collectionId);
    if (!panel || !entry.statusUrl) return;
    var item = panel.querySelector('[data-iiif-source-id="' + sourceId + '"]');
    if (!item) return;

    var state = panels[collectionId] || (panels[collectionId] = {
      collectionId: collectionId,
      sourceIds: [],
      sources: {},
      handle: null,
      failures: 0,
      paused: false
    });
    state.sourceIds.push(sourceId);
    state.sources[sourceId] = {
      statusUrl: entry.statusUrl,
      resyncUrl: entry.resyncUrl || null,
      checkUrl: entry.checkUrl || null,
      status: item.getAttribute('data-iiif-status') || '',
      checkStatus: item.getAttribute('data-iiif-check-status') || '',
      imported: null,
      item: item
    };
  });

  function render(state, sourceId, data) {
    var source = state.sources[sourceId];
    var status = /^[a-z_]+$/.test(String(data.status || '')) ? data.status : 'unknown';
    var imported = Number(data.manifests_imported) || 0;
    var total = Number(data.manifests_total) || 0;
    source.status = status;
    source.imported = imported;
    source.item.setAttribute('data-iiif-status', status);

    var badge = source.item.querySelector('[data-iiif-status-badge]');
    if (badge) {
      badge.textContent = status;
      badge.className = 'iiif-source-status iiif-source-status-' + status;
    }
    var count = source.item.querySelector('[data-iiif-status-count]');
    if (count) count.textContent = imported + ' of ' + total + ' imported';

    var skipped = Number(data.items_skipped) || 0;
    var skippedNote = source.item.querySelector('[data-iiif-status-skipped]');
    if (skippedNote) {
      skippedNote.textContent = skipped + ' skipped (unavailable at UBC)';
      setVisible(skippedNote, skipped > 0);
    }

    var checkStatus = safeStatus(data.check_status);
    source.checkStatus = checkStatus;
    source.item.setAttribute('data-iiif-check-status', checkStatus);
    var summary = source.item.querySelector('[data-iiif-check-summary]');
    if (summary) {
      var checkBadge = summary.querySelector('[data-iiif-check-badge]');
      if (checkBadge) {
        checkBadge.textContent = checkStatus;
        checkBadge.className = 'iiif-source-status iiif-source-status-' + (checkStatus || 'none');
      }
      var detail = summary.querySelector('[data-iiif-check-detail]');
      if (detail) detail.textContent = checkDetail(data);
      setVisible(summary, !!checkStatus);
    }

    var idle = (status === 'done' || status === 'failed') && ACTIVE_STATUSES[checkStatus] !== true;
    var resync = source.item.querySelector('[data-iiif-resync-form]');
    if (resync && source.resyncUrl) resync.setAttribute('action', source.resyncUrl);
    setVisible(resync, idle);
    var check = source.item.querySelector('[data-iiif-check-form]');
    if (check && source.checkUrl) check.setAttribute('action', source.checkUrl);
    setVisible(check, idle);
  }

  function renderTranscribe(state) {
    var anyImported = state.sourceIds.some(function(id) { return state.sources[id].imported > 0; });
    if (!anyImported) return;
    var panel = panelFor(state.collectionId);
    panel.querySelectorAll('[data-iiif-transcribe]').forEach(function(node) { setVisible(node, true); });
  }

  function fetchStatus(source) {
    return fetch(source.statusUrl, {
      headers: { 'Accept': 'application/json' },
      credentials: 'same-origin'
    })
      .then(function(response) {
        return response.ok ? response.json() : Promise.reject(new Error('HTTP ' + response.status));
      })
      .then(function(data) { return data && typeof data === 'object' ? data : null; }, function() { return null; });
  }

  function stop(state) {
    if (state.handle) state.handle.cancel();
    state.handle = null;
  }

  function pause(state) {
    stop(state);
    state.paused = true;
    setVisible(panelFor(state.collectionId).querySelector('[data-iiif-status-paused]'), true);
  }

  function poll(state) {
    var active = state.sourceIds.filter(function(id) { return isActive(state.sources[id]); });
    return Promise.all(active.map(function(id) { return fetchStatus(state.sources[id]); })).then(function(results) {
      var failed = false;
      results.forEach(function(data, index) {
        if (data) render(state, active[index], data);
        else failed = true;
      });
      renderTranscribe(state);
      state.failures = failed ? state.failures + 1 : 0;
      if (state.failures >= MAX_CONSECUTIVE_FAILURES) {
        pause(state);
      } else if (!hasActiveSource(state) || !isPanelOpen(state)) {
        stop(state);
      }
    });
  }

  function start(state) {
    if (state.handle || state.paused) return;
    if (!isPanelOpen(state) || !hasActiveSource(state)) return;
    state.handle = window.PollScheduler.every(function() { return poll(state); }, POLL_INTERVAL_MS);
  }

  document.addEventListener('collection-panel-change', function(event) {
    var detail = event.detail || {};
    var match = /^iiif-(\d+)$/.exec(String(detail.panelId || ''));
    if (!match || !panels[match[1]]) return;
    if (detail.open) start(panels[match[1]]);
    else stop(panels[match[1]]);
  });

  // A #iiif-<id> link may have opened the panel already.
  Object.keys(panels).forEach(function(collectionId) { start(panels[collectionId]); });
})();
