'use strict';

/**
 * Manager / curator surfaces for the collection-scoped Knowledge workbench.
 *
 * Mounted under /manage/collections/:collectionId/knowledge by routes/manage.js.
 *
 * Per docs/superpowers/specs/2026-06-26-collection-scoped-knowledge-workbench-design.md
 * (Mount points / Dashboard / List + queue pages / Data flow and query scoping)
 * and docs/superpowers/plans/2026-06-26-collection-scoped-knowledge-workbench.md
 * (Tasks 3.4-3.7).
 *
 * Per AGENTS.md / CLAUDE.md (Citation requirement) and
 * docs/development-principles.md (Hide unavailable actions), non-admin
 * managers do not see admin-only knowledge surfaces in the rail nav.
 */

const express = require('express');
const router = express.Router({ mergeParams: true });

const { requireCollectionRole, buildAccessOpts } = require('../middleware/auth');
const { asyncHandler } = require('../utils/async-handler');
const logger = require('../utils/logger');
const { flashesFromQuery } = require('../utils/flash-from-query');
const { buildReviewItem } = require('../utils/knowledge-review-items');
const { decorateSuggestionsDisplay } = require('../utils/knowledge-curation-actions');
const {
  collectionsAsync,
  citationsAsync,
  entitiesAsync,
  entityAliasesAsync,
  authoritiesAsync,
  authorityLinkSuggestionsAsync,
  sentimentAsync,
  sentimentPhraseSuppressionsAsync,
  extractionJobsAsync,
  collectionScopeAsync
} = require('../database/db');

const PAGE_SIZE = 50;
const SUGGESTIONS_PAGE_SIZE = 25;
const KNOWN_MATCH_METHODS = ['exact_canonical', 'alias', 'fuzzy', 'embedding', 'manual'];

// All manager surfaces require manager-or-better on the collection.
// The parent router (/manage) already requires admin-or-manager-on-any.
router.use(requireCollectionRole('manager'));

// Manager actions (#125): review, suggestions, phrase targets and authority
// merge/delete, each checked item-in-collection. Mounted after the manager
// gate so every action passes it first; see routes/manage-knowledge-actions.js.
router.use(require('./manage-knowledge-actions'));

// ── helpers ───────────────────────────────────────────────────────────────────

function urlPrefixFor(collectionId) {
  return `/manage/collections/${collectionId}/knowledge`;
}

async function loadCollection(req, res) {
  const collectionId = parseInt(req.params.collectionId, 10);
  const collection = await collectionsAsync.getById(collectionId);
  if (!collection) {
    res.status(404).render('error', { message: 'Collection not found', error: {} });
    return null;
  }
  return { collectionId, collection };
}

function baseLocals({ req, collection, activeKnowledgePage }) {
  return {
    collection,
    isAdmin: req.user.role === 'admin',
    activePage: 'knowledge',
    activeKnowledgePage,
    urlPrefix: urlPrefixFor(collection.id)
    // No csrfToken option: res.locals.csrfToken is the only page token
    // (docs/ui-template-standards.md "CSRF"; #105).
  };
}

// Run a count helper and return either { value } or { error: message }. The
// dashboard renders an error placeholder for failing tiles per the spec
// "Soft-fail per tile" rule instead of crashing the whole page.
async function safeCount(label, fn) {
  try {
    return { value: await fn() };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[manage-knowledge] count helper "${label}" failed:`, err && err.message);
    return { error: err && err.message ? err.message : 'count failed' };
  }
}

// A list page's query failed (#126, FR3). Log it and return the flag the
// shared list partials read to render "Couldn't load … Try again." instead
// of the empty state, which would read as "nothing waiting". The dashboard
// keeps its per-tile soft-fail above.
function reportListLoadError(label, err, collectionId) {
  void logger.error('manage-knowledge', `Manage knowledge ${label} list failed to load.`, {
    collectionId,
    error: err && err.message ? err.message : String(err)
  });
  return true;
}

// Feedback for the manage action redirects (#125;
// docs/ui-template-standards.md "Feedback States"). Counts are parsed as
// integers so a crafted query cannot inject text.
function authorityFlashes(query) {
  const flashes = [];
  const merged = parseInt(query.bulkMerged, 10);
  const deleted = parseInt(query.bulkDeleted, 10);
  if (Number.isInteger(merged) && merged > 0) {
    flashes.push({ type: 'success', message: `Merged ${merged} authorit${merged === 1 ? 'y' : 'ies'}.` });
  }
  if (Number.isInteger(deleted) && deleted > 0) {
    flashes.push({ type: 'success', message: `Deleted ${deleted} authorit${deleted === 1 ? 'y' : 'ies'}.` });
  }
  return flashes.concat(flashesFromQuery(query, []));
}

function phraseTargetFlashes(query) {
  const flashes = query.saved ? [{ type: 'success', message: 'Phrase target promoted.' }] : [];
  return flashes.concat(flashesFromQuery(query, []));
}

// Format dashboard count payloads into a single visible number. The count
// helpers return objects with shapes like { total, byType } or { total },
// or job-counter objects with multiple keys. For job counters we sum the
// hygiene-relevant counters so curators see a single "incidents" tile value;
// the breakdown is available at /admin/jobs?type=extraction.
function formatDashboardCount(value) {
  if (value == null) return '0';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object') {
    if (typeof value.total === 'number') return String(value.total);
    // Quality counters fallback: sum the hygiene counters.
    const verbatim = Number(value.verbatim_mismatch || 0);
    const unresolvedRel = Number(value.unresolved_rel || 0);
    const unresolvedDate = Number(value.unresolved_date || 0);
    const failed = Number(value.failed_jobs || 0);
    return String(verbatim + unresolvedRel + unresolvedDate + failed);
  }
  return String(value);
}

// ── Dashboard ────────────────────────────────────────────────────────────────

router.get('/', asyncHandler(async (req, res) => {
  const loaded = await loadCollection(req, res);
  if (!loaded) return;
  const { collectionId, collection } = loaded;

  const [
    pendingCitations,
    pendingSuggestions,
    pendingPhraseTargets,
    entityTotals,
    authoritiesTouched,
    unresolvedEntities,
    qualityCounters
  ] = await Promise.all([
    safeCount('pendingCitations', () => citationsAsync.countPendingByCollection(collectionId)),
    safeCount('pendingSuggestions', () => authorityLinkSuggestionsAsync.countPendingByCollection(collectionId)),
    safeCount('pendingPhraseTargets', () => sentimentAsync.countPendingPhraseTargetsByCollection(collectionId)),
    safeCount('entityTotals', () => entitiesAsync.countByCollection(collectionId)),
    safeCount('authoritiesTouched', () => authoritiesAsync.countDistinctTouchedByCollection(collectionId)),
    safeCount('unresolvedEntities', () => entitiesAsync.countUnresolvedByCollection(collectionId)),
    safeCount('qualityCounters', () => extractionJobsAsync.sumQualityCountersByCollection(collectionId))
  ]);

  res.render('manage/collections/knowledge/dashboard', {
    ...baseLocals({ req, collection, activeKnowledgePage: 'overview' }),
    pageTitle: `${collection.name} — Knowledge`,
    counts: {
      pendingCitations,
      pendingSuggestions,
      pendingPhraseTargets,
      entityTotals,
      authoritiesTouched,
      unresolvedEntities,
      qualityCounters
    },
    formatDashboardCount
  });
}));

// ── Review extractions (collection-scoped pending evidence queue) ────────────

router.get('/review-extractions', asyncHandler(async (req, res) => {
  const loaded = await loadCollection(req, res);
  if (!loaded) return;
  const { collectionId, collection } = loaded;

  const status = ['pending', 'approved', 'rejected', 'all'].includes(req.query.status)
    ? req.query.status
    : 'pending';
  const reviewKind = ['all', 'entity', 'relationship', 'date'].includes(req.query.kind)
    ? req.query.kind
    : 'all';
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const offset = (page - 1) * PAGE_SIZE;

  // Use citationsAsync.list with the collectionId opt when available. The
  // existing knowledge-graph list helper accepts a collectionId option for
  // the admin path; if not, we render an empty queue with a notice via the
  // partial empty state. Per spec "Data flow and query scoping" (Review
  // queue) the scope is c.document_id -> document_collections.
  // Rows are decorated by the same builder as the admin queue (#126 FR2.1),
  // with this surface's prefix so preview and "back" links stay on manage
  // (FR8). A list failure is logged and shown as an error, not swallowed
  // into the empty state (FR3).
  const urlPrefix = urlPrefixFor(collectionId);
  let reviewItems = [];
  let totalCount = 0;
  let loadError = false;
  try {
    const rows = await citationsAsync.list(status, PAGE_SIZE, offset, {
      ...buildAccessOpts(req),
      reviewKind: reviewKind === 'all' ? null : reviewKind,
      collectionId
    });
    reviewItems = (rows || []).map((row) => buildReviewItem(row, status, page, reviewKind, { urlPrefix }));
  } catch (err) {
    loadError = reportListLoadError('review', err, collectionId);
  }
  // Total count for the active status. Both branches use a real SQL count
  // so pagination reflects the true set. The previous fallback of
  // `reviewItems.length + offset` for non-pending statuses lied whenever
  // the current page was full — the header claimed totalPages=1 and rows
  // beyond the first page were unreachable from the manager UI.
  try {
    const statusForCount = status === 'all' ? null : status;
    const breakdown = status === 'pending'
      ? await citationsAsync.countPendingByCollection(collectionId)
      : await citationsAsync.countByCollectionAndStatus(collectionId, statusForCount);
    totalCount = reviewKind === 'all'
      ? Number(breakdown.total || 0)
      : Number(breakdown[reviewKind] || 0);
  } catch (err) {
    void logger.warn('manage-knowledge', 'Manage knowledge review count failed.', {
      collectionId,
      error: err && err.message ? err.message : String(err)
    });
    totalCount = reviewItems.length;
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));

  res.render('manage/collections/knowledge/review-extractions', {
    ...baseLocals({ req, collection, activeKnowledgePage: 'review-extractions' }),
    pageTitle: `${collection.name} — Review Extractions`,
    surfaceTitle: 'Pending evidence review',
    reviewItems,
    loadError,
    approvalStatus: status,
    reviewKind,
    reviewKindLabel: reviewKind === 'all' ? 'All evidence' : reviewKind,
    totalCount,
    totalPages,
    currentPage: page,
    flashes: flashesFromQuery(req.query, ['confirmed', 'rejected', 'deleted'])
  });
}));

// ── Authority-link suggestions (collection-scoped pending review) ────────────

router.get('/authorities/suggestions', asyncHandler(async (req, res) => {
  const loaded = await loadCollection(req, res);
  if (!loaded) return;
  const { collectionId, collection } = loaded;

  const status = ['pending', 'approved', 'rejected', 'all'].includes(req.query.status)
    ? req.query.status
    : 'pending';
  const matchMethodRaw = req.query.matchMethod || req.query.match_method;
  const matchMethodFilter = Array.isArray(matchMethodRaw)
    ? matchMethodRaw.filter((m) => KNOWN_MATCH_METHODS.includes(m))
    : (KNOWN_MATCH_METHODS.includes(matchMethodRaw) ? [matchMethodRaw] : []);

  let suggestions = [];
  const decisionUnits = [];
  const nextCursor = null;
  const groupedTruncated = false;
  const groupedTotalUnits = 0;
  let loadError = false;

  try {
    // Use the flat list path for both pending and non-pending statuses on
    // the manage surface; listPendingGrouped does not (yet) accept a
    // collectionId opt, so we'd have to post-filter its result, which is
    // wasteful. The grouped disambiguation experience is admin-only for
    // PR 3; the manage surface renders flat-list cards which the partial
    // already supports via its non-pending branch shape. The rows are
    // decorated like the admin queue so cards mark their context pending
    // and the page script loads it from this collection's context.json
    // (#125 FR5.1).
    suggestions = decorateSuggestionsDisplay(await authorityLinkSuggestionsAsync.list(status, SUGGESTIONS_PAGE_SIZE, {
      matchMethodFilter,
      collectionId
    }) || []);
  } catch (err) {
    loadError = reportListLoadError('authority suggestions', err, collectionId);
  }

  res.render('manage/collections/knowledge/authority-suggestions', {
    ...baseLocals({ req, collection, activeKnowledgePage: 'authority-suggestions' }),
    pageTitle: `${collection.name} — Authority Suggestions`,
    surfaceTitle: 'Pending authority suggestions',
    suggestions,
    loadError,
    decisionUnits,
    status,
    matchMethodFilter,
    nextCursor,
    groupedTruncated,
    groupedTotalUnits,
    // Consumed by the admin-authority-suggestions.js bootstrap payload so
    // the client script knows how many rows the server thinks fit on a
    // page. Must match SUGGESTIONS_PAGE_SIZE above.
    pageSize: SUGGESTIONS_PAGE_SIZE
  });
}));

// ── Entities (collection-scoped browse) ───────────────────────────────────────

router.get('/entities', asyncHandler(async (req, res) => {
  const loaded = await loadCollection(req, res);
  if (!loaded) return;
  const { collectionId, collection } = loaded;

  const typeFilter = req.query.type ? String(req.query.type) : 'all';
  const q = String(req.query.q || '').trim();
  // The dashboard's "Unresolved entities" tile drill-links here with
  // ?unresolved=1; the handler must honor it or the drill-down collapses
  // to the full entities list.
  const unresolved = req.query.unresolved === '1' || req.query.unresolved === 'true';
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const offset = (page - 1) * PAGE_SIZE;

  let entities = [];
  let totalCount = 0;
  let loadError = false;
  try {
    // listForAdmin understands { collectionId, type, unresolved, q, limit,
    // offset }. Search is pushed into SQL (PR 7 fix) so pagination reflects
    // the true filtered set — the earlier in-memory filter applied AFTER
    // LIMIT/OFFSET made rows past page 1 unreachable when a manager
    // searched a large collection.
    const opts = {
      collectionId,
      limit: PAGE_SIZE,
      offset,
      type: typeFilter !== 'all' ? typeFilter : undefined,
      unresolved: unresolved || undefined,
      q: q || undefined
    };
    entities = typeof entitiesAsync.listForAdmin === 'function'
      ? await entitiesAsync.listForAdmin(opts)
      : [];

    // Total count uses the same WHERE clause via countMatchingForAdmin so
    // the header reflects the filtered set (not the collection total).
    totalCount = typeof entitiesAsync.countMatchingForAdmin === 'function'
      ? await entitiesAsync.countMatchingForAdmin(opts)
      : entities.length;
  } catch (err) {
    loadError = reportListLoadError('entities', err, collectionId);
  }

  // Decorate with citation/alias counts to keep the table consistent with the
  // admin entities list, which uses these same batch accessors. This replaces
  // two queries per listed entity — fetching every alias row and every
  // citation row only to take `.length` — with one batched call each. Both
  // per-entity calls passed no opts, so the unfiltered batch helpers are
  // behaviour-preserving.
  const entityIds = entities.map((entity) => entity.id);
  const aliasCountByEntity = new Map();
  const citationCountByEntity = new Map();
  try {
    if (entityAliasesAsync && typeof entityAliasesAsync.getByEntityIds === 'function') {
      for (const alias of (await entityAliasesAsync.getByEntityIds(entityIds)) || []) {
        const key = Number(alias.entity_id);
        aliasCountByEntity.set(key, (aliasCountByEntity.get(key) || 0) + 1);
      }
    }
  } catch (_) { /* leave alias counts at 0 */ }
  try {
    if (citationsAsync && typeof citationsAsync.getCountsByEntityIds === 'function') {
      for (const row of (await citationsAsync.getCountsByEntityIds(entityIds)) || []) {
        citationCountByEntity.set(Number(row.entity_id), Number(row.count) || 0);
      }
    }
  } catch (_) { /* leave citation counts at 0 */ }

  // Build and Test loop-back 1 (#125 FR8, R-05): the public entity page
  // (routes/entities.js) opens only when the viewer can see an approved
  // citation, so an entity whose evidence in this collection is all pending
  // would link to a 403. One batched, read-only query marks which listed
  // entities have an approved citation in a document of this collection;
  // the shared partial shows the others unlinked
  // (docs/ui-template-standards.md, manage link bases). If the query fails,
  // the entities stay unmarked and keep today's links, and the failure is
  // logged rather than swallowed.
  let publicEntityIds = null;
  if (entityIds.length) {
    try {
      publicEntityIds = new Set(
        await collectionScopeAsync.filterEntityIdsWithApprovedCitationInCollection(entityIds, collectionId)
      );
    } catch (err) {
      void logger.warn('manage-knowledge', 'Manage knowledge entities approved-citation lookup failed.', {
        collectionId,
        error: err && err.message ? err.message : String(err)
      });
    }
  }

  const enriched = entities.map((entity) => ({
    ...entity,
    alias_count: aliasCountByEntity.get(Number(entity.id)) || 0,
    citation_count: citationCountByEntity.get(Number(entity.id)) || 0,
    ...(publicEntityIds ? { has_public_page: publicEntityIds.has(Number(entity.id)) } : {})
  }));

  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));

  res.render('manage/collections/knowledge/entities', {
    ...baseLocals({ req, collection, activeKnowledgePage: 'entities' }),
    pageTitle: `${collection.name} — Entities`,
    surfaceTitle: 'Entities in this collection',
    entities: enriched,
    loadError,
    q,
    typeFilter,
    totalCount,
    totalPages,
    currentPage: page
  });
}));

// ── Authorities touched by this collection ───────────────────────────────────

router.get('/authorities', asyncHandler(async (req, res) => {
  const loaded = await loadCollection(req, res);
  if (!loaded) return;
  const { collectionId, collection } = loaded;

  const q = String(req.query.q || '').trim();
  const typeFilter = String(req.query.type || '').trim();
  const sort = ['name', 'type', 'members', 'documents'].includes(req.query.sort)
    ? req.query.sort
    : 'name';
  const direction = req.query.direction === 'desc' ? 'desc' : 'asc';
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);

  let rows = [];
  let loadError = false;
  try {
    rows = await authoritiesAsync.listTouchedByCollection(collectionId);
  } catch (err) {
    loadError = reportListLoadError('authorities', err, collectionId);
  }

  // In-memory filtering + sort. The touched-by-collection helper returns
  // all rows (typically a few hundred at most for a single collection); a
  // dedicated paginated query is a future optimization if the page grows.
  // `in_collection_members` = distinct entity rows cited in THIS collection
  //   (shown as the "Members here" column via the shared partial's
  //   `member_count` local).
  // `document_count` = distinct source documents (across the corpus) that
  //   have citations backing any member of the authority. Same semantic as
  //   the admin authorities page uses.
  let filtered = rows.map((row) => ({
    ...row,
    member_count: Number(row.in_collection_members || row.member_count || 0),
    document_count: Number(row.document_count || 0)
  }));
  if (q) {
    const needle = q.toLowerCase();
    filtered = filtered.filter((row) => (row.canonical_name || '').toLowerCase().includes(needle));
  }
  if (typeFilter) {
    filtered = filtered.filter((row) => row.authority_type === typeFilter);
  }
  filtered.sort((a, b) => {
    const dir = direction === 'desc' ? -1 : 1;
    if (sort === 'type') return dir * String(a.authority_type || '').localeCompare(String(b.authority_type || ''));
    if (sort === 'members') return dir * ((a.member_count || 0) - (b.member_count || 0));
    if (sort === 'documents') return dir * ((a.document_count || 0) - (b.document_count || 0));
    return dir * String(a.canonical_name || '').localeCompare(String(b.canonical_name || ''));
  });

  const totalCount = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  const offset = (page - 1) * PAGE_SIZE;
  const authorities = filtered.slice(offset, offset + PAGE_SIZE);

  // authorityListPath builds manage-scoped URLs so the partial's sort/page
  // links land back on this surface rather than /admin/knowledge/...
  const urlPrefix = urlPrefixFor(collectionId);
  function authorityListPath(params = {}) {
    const merged = {
      q: params.q != null ? params.q : q,
      type: params.type != null ? params.type : typeFilter,
      sort: params.sort != null ? params.sort : sort,
      direction: params.direction != null ? params.direction : direction,
      page: params.page != null ? params.page : page
    };
    const search = new URLSearchParams();
    if (merged.q) search.set('q', merged.q);
    if (merged.type) search.set('type', merged.type);
    if (merged.sort && merged.sort !== 'name') search.set('sort', merged.sort);
    if (merged.direction && merged.direction !== 'asc') search.set('direction', merged.direction);
    if (merged.page && merged.page !== 1) search.set('page', String(merged.page));
    const qs = search.toString();
    return `${urlPrefix}/authorities${qs ? '?' + qs : ''}`;
  }

  const currentUrl = authorityListPath({});

  res.render('manage/collections/knowledge/authorities', {
    ...baseLocals({ req, collection, activeKnowledgePage: 'authorities' }),
    pageTitle: `${collection.name} — Authorities`,
    surfaceTitle: 'Authorities touched by this collection',
    authorities,
    loadError,
    flashes: authorityFlashes(req.query),
    q,
    typeFilter,
    sort,
    direction,
    totalCount,
    totalPages,
    currentPage: page,
    currentUrl,
    authorityListPath
  });
}));

// ── Sentiment phrase-targets (collection-scoped queue) ────────────────────────

router.get('/sentiment/phrase-targets', asyncHandler(async (req, res) => {
  const loaded = await loadCollection(req, res);
  if (!loaded) return;
  const { collectionId, collection } = loaded;

  const tab = req.query.tab === 'suppressed' ? 'suppressed' : 'active';
  const q = String(req.query.q || '').trim();
  const polarity = ['positive', 'negative', 'neutral', 'mixed'].includes(String(req.query.polarity || ''))
    ? String(req.query.polarity)
    : '';
  const minFrequency = Math.max(1, parseInt(req.query.minFrequency, 10) || 1);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);

  let aggregated = [];
  let suppressed = [];
  let totalCount = 0;
  let loadError = false;
  try {
    if (tab === 'active' && typeof sentimentAsync.aggregatePhraseTargets === 'function') {
      const filterOpts = {
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
        includeSuppressed: false,
        minFrequency,
        q,
        collectionId,
        polarity
      };
      aggregated = await sentimentAsync.aggregatePhraseTargets(filterOpts);
      totalCount = typeof sentimentAsync.countPhraseTargets === 'function'
        ? await sentimentAsync.countPhraseTargets(filterOpts)
        : aggregated.length;
    } else if (tab === 'suppressed' && sentimentPhraseSuppressionsAsync && typeof sentimentPhraseSuppressionsAsync.list === 'function') {
      suppressed = await sentimentPhraseSuppressionsAsync.list();
      totalCount = suppressed.length;
    }
  } catch (err) {
    loadError = reportListLoadError('phrase targets', err, collectionId);
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));

  // #125 FR6: promote and promote-existing POST to this collection's manage
  // routes (routes/manage-knowledge-actions.js), narrowed to the
  // collection, and the typeahead searches this collection's entities. So
  // the partial gets the manage prefix, which also keeps pagination on this
  // surface. Suppression is global by schema and stays admin-only; the
  // manage partial hides its forms (canSuppress: false).

  res.render('manage/collections/knowledge/phrase-targets', {
    ...baseLocals({ req, collection, activeKnowledgePage: 'sentiment-phrase-targets' }),
    pageTitle: `${collection.name} — Phrase Targets`,
    surfaceTitle: 'Phrase targets',
    tab,
    aggregated,
    suppressed,
    q,
    polarity,
    minFrequency,
    page,
    totalCount,
    totalPages,
    loadError,
    flashes: phraseTargetFlashes(req.query),
    listUrlPrefix: urlPrefixFor(collectionId)
  });
}));

module.exports = router;
