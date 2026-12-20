'use strict';

/**
 * Collection-scoped knowledge actions for collection managers (#125).
 *
 * Mounted by routes/manage-knowledge.js after its
 * requireCollectionRole('manager') gate, under
 * /manage/collections/:collectionId/knowledge. Every action therefore passes
 * requireAdminOrManager (routes/manage.js), then the manager role on the
 * collection in the URL, then an item-in-collection check
 * (middleware/collection-scope.js, database/models/collection-scope.js).
 * /admin stays admin-only (server.js) and its handlers are unchanged (FR9).
 *
 * The action bodies are shared with the admin routes through
 * utils/knowledge-curation-actions.js (requirements Q1 A); this router keeps
 * the admin JSON shapes, scopes status counts and phrase promotion to the
 * collection, and logs its own `manage.*` audit events with collectionId and
 * surface: 'manage' (NFR3).
 *
 * Per docs/knowledge-graph-design.md "Relaxed-auth pattern for in-scope
 * POSTs" (out-of-scope items answer not found, mixed bulk refused whole) and
 * docs/development-principles.md "Access predicates fail closed" and
 * "Guards must be symmetric" (one check per kind, shared by single, bulk and
 * inverse actions). Authority merge and delete require every selected
 * authority to be wholly in the collection, checked inside the write's
 * transaction (FR7). Rename, canonical edits and suppressions stay
 * admin-only.
 */

const express = require('express');
const router = express.Router({ mergeParams: true });

const { asyncHandler } = require('../utils/async-handler');
const audit = require('../utils/audit-log');
const { CITATION_APPROVAL_STATUSES } = require('../utils/knowledge-approval');
const curationActions = require('../utils/knowledge-curation-actions');
const { buildCitationPreviewResponse } = require('../utils/knowledge-review-items');
const {
  requireInCollection,
  requireAllInCollection,
  sendNotFound,
  parseIdList,
  BULK_CAP
} = require('../middleware/collection-scope');
const { toPositiveInt } = require('../database/models/collection-scope');

const REVIEW_STATUSES = ['pending', 'approved', 'rejected', 'all'];
const REVIEW_KINDS = ['all', 'entity', 'relationship', 'date'];

function getDb() {
  return require('../database/db');
}

function collectionIdOf(req) {
  return toPositiveInt(req.params.collectionId);
}

function urlPrefixFor(collectionId) {
  return `/manage/collections/${collectionId}/knowledge`;
}

function manageAudit(req, action, payload) {
  audit.log(action, {
    ...audit.reqContext(req),
    collectionId: collectionIdOf(req),
    surface: 'manage',
    ...payload
  });
}

function withQuery(path, params = {}) {
  const url = new URL(path, 'http://localhost');
  Object.entries(params).forEach(([key, value]) => {
    if (value !== null && value !== undefined && value !== '') {
      url.searchParams.set(key, String(value));
    }
  });
  return url.pathname + url.search;
}

// ── Review queue (FR1, FR4.2) ────────────────────────────────────────────────

function requestWantsJson(req) {
  const accept = String(req.get('accept') || '').toLowerCase();
  const requestedWith = String(req.get('x-requested-with') || '').toLowerCase();
  return requestedWith === 'xmlhttprequest'
    || requestedWith === 'fetch'
    || accept.includes('application/json');
}

function reviewFormContext(req) {
  return {
    status: REVIEW_STATUSES.includes(req.body.status) ? req.body.status : 'pending',
    reviewKind: REVIEW_KINDS.includes(req.body.kind) ? req.body.kind : 'all',
    page: Math.max(1, parseInt(req.body.page, 10) || 1)
  };
}

function reviewQueueRedirect(req, ctx, extra) {
  return withQuery(`${urlPrefixFor(collectionIdOf(req))}/review-extractions`, {
    status: ctx.status,
    page: ctx.page,
    kind: ctx.reviewKind !== 'all' ? ctx.reviewKind : null,
    ...extra
  });
}

// FR1.1: the JSON response carries status counts for THIS collection (the
// admin handler's are corpus-wide), in the same { pending, approved,
// rejected } shape the review page script reads.
async function collectionStatusCounts(collectionId, reviewKind) {
  const { citationsAsync } = getDb();
  const counts = {};
  for (const status of [CITATION_APPROVAL_STATUSES.PENDING, CITATION_APPROVAL_STATUSES.APPROVED, CITATION_APPROVAL_STATUSES.REJECTED]) {
    const breakdown = await citationsAsync.countByCollectionAndStatus(collectionId, status);
    counts[status] = Number((reviewKind === 'all' ? breakdown.total : breakdown[reviewKind]) || 0);
  }
  return counts;
}

async function reviewSuccess(req, res, ctx, { action, citationId, message, flag }) {
  if (!requestWantsJson(req)) {
    return res.redirect(reviewQueueRedirect(req, ctx, { [flag]: 1 }));
  }
  const statusCounts = await collectionStatusCounts(collectionIdOf(req), ctx.reviewKind);
  const totalCount = ctx.status === 'all'
    ? statusCounts.pending + statusCounts.approved + statusCounts.rejected
    : Number(statusCounts[ctx.status] || 0);
  return res.json({
    ok: true,
    action,
    citationId,
    message,
    activeStatus: ctx.status,
    reviewKind: ctx.reviewKind,
    totalCount,
    statusCounts
  });
}

function reviewError(req, res, ctx, message, code) {
  if (requestWantsJson(req)) {
    return res.status(code).json({ ok: false, error: message });
  }
  return res.redirect(reviewQueueRedirect(req, ctx, { error: message }));
}

router.get('/review-extractions/:id/preview', requireInCollection('citation', 'id'), asyncHandler(async (req, res) => {
  const { status, body } = await buildCitationPreviewResponse(toPositiveInt(req.params.id));
  return res.status(status).json(body);
}));

// Bulk routes are registered before the /:id routes so 'bulk' never reaches
// the :id handlers.
const BULK_REVIEW = [
  { action: 'approve', event: 'manage.citations_bulk_approved' },
  { action: 'reject', event: 'manage.citations_bulk_rejected' },
  { action: 'delete', event: 'manage.citations_bulk_deleted' }
];

BULK_REVIEW.forEach(({ action, event }) => {
  router.post(`/review-extractions/bulk/${action}`, express.json(), requireAllInCollection('citation', 'ids'), asyncHandler(async (req, res) => {
    const ids = req.collectionScopedIds;
    const { count } = await curationActions.bulkCitations(action, ids, { userId: req.user.id });
    manageAudit(req, event, { ids, count });
    res.json({ success: true, count });
  }));
});

router.post('/review-extractions/:id/confirm', express.urlencoded({ extended: false }), requireInCollection('citation', 'id'), asyncHandler(async (req, res) => {
  const ctx = reviewFormContext(req);
  const citationId = toPositiveInt(req.params.id);
  try {
    await curationActions.confirmCitation({ id: citationId, userId: req.user.id });
  } catch (err) {
    return reviewError(req, res, ctx, err.message, 500);
  }
  manageAudit(req, 'manage.citation_confirmed', { citationId });
  return reviewSuccess(req, res, ctx, { action: 'approved', citationId, message: 'Citation approved.', flag: 'confirmed' });
}));

router.post('/review-extractions/:id/reject', express.urlencoded({ extended: false }), requireInCollection('citation', 'id'), asyncHandler(async (req, res) => {
  const ctx = reviewFormContext(req);
  const citationId = toPositiveInt(req.params.id);
  try {
    await curationActions.rejectCitation({ id: citationId, userId: req.user.id });
  } catch (err) {
    return reviewError(req, res, ctx, err.message, 500);
  }
  manageAudit(req, 'manage.citation_rejected', { citationId });
  return reviewSuccess(req, res, ctx, { action: 'rejected', citationId, message: 'Citation rejected.', flag: 'rejected' });
}));

router.post('/review-extractions/:id/delete', express.urlencoded({ extended: false }), requireInCollection('citation', 'id'), asyncHandler(async (req, res) => {
  const ctx = reviewFormContext(req);
  const citationId = toPositiveInt(req.params.id);
  let result;
  try {
    result = await curationActions.deleteCitation({ id: citationId });
  } catch (err) {
    return reviewError(req, res, ctx, err.message, 500);
  }
  if (!result.ok) return reviewError(req, res, ctx, result.error, result.status);
  manageAudit(req, 'manage.citation_deleted', { citationId });
  return reviewSuccess(req, res, ctx, { action: 'deleted', citationId, message: 'Citation deleted.', flag: 'deleted' });
}));

// ── Authority-link suggestions (FR5, FR5.1) ──────────────────────────────────

router.get('/authorities/suggestions/context.json', asyncHandler(async (req, res) => {
  const db = getDb();
  const requested = parseIdList(String(req.query.ids || '').split(',')).slice(0, 100);
  // An out-of-scope id is left out exactly as a nonexistent one would be.
  const ids = await db.collectionScopeAsync.filterSuggestionIdsInCollection(requested, collectionIdOf(req));
  if (!ids.length) return res.json({ suggestions: [] });
  const rows = db.authorityLinkSuggestionsAsync.getByIds
    ? await db.authorityLinkSuggestionsAsync.getByIds(ids, { includeContext: true })
    : [];
  res.json({ suggestions: curationActions.decorateSuggestionsDisplay(rows) });
}));

const BULK_SUGGESTIONS = [
  { action: 'approve', event: 'manage.authority_suggestions_bulk_approved' },
  { action: 'reject', event: 'manage.authority_suggestions_bulk_rejected' }
];

BULK_SUGGESTIONS.forEach(({ action, event }) => {
  router.post(`/authorities/suggestions/bulk/${action}`, express.json(), requireAllInCollection('suggestion', 'ids'), asyncHandler(async (req, res) => {
    const ids = req.collectionScopedIds;
    const { results, removedIds, succeeded } = await curationActions.bulkSuggestions(action, ids, { userId: req.user.id });
    manageAudit(req, event, { requested: ids.length, succeeded, removedIds });
    res.json({ results, removedIds });
  }));
});

router.post('/authorities/suggestions/:id/approve', express.json(), requireInCollection('suggestion', 'id'), asyncHandler(async (req, res) => {
  const suggestionId = toPositiveInt(req.params.id);
  const result = await curationActions.approveSuggestion({ id: suggestionId, userId: req.user.id });
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  manageAudit(req, 'manage.authority_suggestion_approved', {
    suggestionId,
    entityId: result.suggestion.entity_id,
    suggestedAuthorityId: result.suggestion.suggested_authority_id,
    removedSiblingIds: result.removedSiblingIds
  });
  res.json({ success: true, suggestionId, removedSiblingIds: result.removedSiblingIds });
}));

router.post('/authorities/suggestions/:id/reject', express.json(), requireInCollection('suggestion', 'id'), asyncHandler(async (req, res) => {
  const suggestionId = toPositiveInt(req.params.id);
  const result = await curationActions.rejectSuggestion({ id: suggestionId, userId: req.user.id });
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  manageAudit(req, 'manage.authority_suggestion_rejected', {
    suggestionId,
    entityId: result.suggestion.entity_id,
    suggestedAuthorityId: result.suggestion.suggested_authority_id
  });
  res.json({ success: true, suggestionId });
}));

// ── Phrase targets (FR6) ─────────────────────────────────────────────────────

const POLARITIES = ['positive', 'negative', 'neutral', 'mixed'];

function phraseListPath(req, extra = {}) {
  const body = req.body || {};
  const minFrequency = Math.max(1, parseInt(body.minFrequency, 10) || 1);
  const page = Math.max(1, parseInt(body.page, 10) || 1);
  return withQuery(`${urlPrefixFor(collectionIdOf(req))}/sentiment/phrase-targets`, {
    tab: 'active',
    q: String(body.q || '').trim(),
    polarity: POLARITIES.includes(String(body.polarity || '')) ? String(body.polarity) : '',
    minFrequency: minFrequency !== 1 ? minFrequency : null,
    page: page > 1 ? page : null,
    ...extra
  });
}

// Normalizes the posted phrase with the shared normalizer and checks it
// occurs in the collection; out of scope answers not found.
async function scopedPhrase(req) {
  const db = getDb();
  const raw = String(req.body.phrase_normalized || req.body.phrase || '').trim();
  if (!raw) return null;
  const normalized = db.normalizeSentimentPhrase ? db.normalizeSentimentPhrase(raw) : raw.toLowerCase();
  const inScope = await db.collectionScopeAsync.phraseInCollection(normalized, collectionIdOf(req));
  return inScope ? normalized : null;
}

function promotionScope(req, phraseNormalized) {
  const collectionId = collectionIdOf(req);
  const polarity = String(req.body.polarity || '');
  return {
    collectionId,
    polarity: POLARITIES.includes(polarity) ? polarity : '',
    phraseNormalized,
    // SECURITY-critical: the update is narrowed to this collection's
    // documents, so the same phrase elsewhere is untouched
    // (docs/knowledge-graph-design.md "Phrase-target promotion").
    scopeCollectionIds: [collectionId]
  };
}

router.post('/sentiment/phrase-targets/promote', express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const phraseNormalized = await scopedPhrase(req);
  if (!phraseNormalized) return sendNotFound(req, res);

  // Review R-03 (FR6, NFR3): record the validated normalized phrase the
  // scope check matched, never the free-form posted `phrase`, so the entity's
  // `promoted_from_phrase` and the audit trail name the text that was
  // actually retargeted (docs/development-principles.md "Keep Evidence
  // Traceable").
  const phrase = phraseNormalized;
  const scope = promotionScope(req, phraseNormalized);
  const result = await curationActions.promotePhrase({
    phrase,
    entityType: String(req.body.entity_type || '').trim(),
    canonicalName: String(req.body.canonical_name || '').trim(),
    scope,
    userId: req.user.id
  });
  if (!result.ok) return res.redirect(phraseListPath(req, { error: result.error }));

  manageAudit(req, 'manage.sentiment_phrase_promoted', {
    phrase,
    entityId: result.entityId,
    scope,
    annotationsRetargeted: result.annotationsRetargeted,
    citationIds: result.citationIds
  });
  res.redirect(phraseListPath(req, { saved: 1 }));
}));

router.post('/sentiment/phrase-targets/promote-existing', express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const db = getDb();
  const phraseNormalized = await scopedPhrase(req);
  if (!phraseNormalized) return sendNotFound(req, res);

  const entityId = toPositiveInt(String(req.body.entity_id || '').trim());
  if (!entityId) return res.redirect(phraseListPath(req, { error: 'Existing entity is required.' }));
  // FR6: the target entity must be in the collection too (closes the
  // missing target check found in developer-scan F2).
  if (!(await db.collectionScopeAsync.entityInCollection(entityId, collectionIdOf(req)))) {
    return sendNotFound(req, res);
  }

  // Review R-03: the normalized in-scope phrase, as in promote above.
  const phrase = phraseNormalized;
  const scope = promotionScope(req, phraseNormalized);
  const result = await curationActions.promotePhraseExisting({ phrase, entityId, scope, userId: req.user.id });
  if (!result.ok) return res.redirect(phraseListPath(req, { error: result.error }));

  manageAudit(req, 'manage.sentiment_phrase_promoted_existing', {
    phrase,
    entityId,
    scope,
    annotationsRetargeted: result.annotationsRetargeted,
    citationIds: result.citationIds
  });
  res.redirect(phraseListPath(req, { saved: 1 }));
}));

// Typeahead search for promote-existing: the admin entity-search JSON shape,
// limited to entities cited in this collection.
router.get('/entities/api/search', asyncHandler(async (req, res) => {
  const db = getDb();
  const q = String(req.query.q || '').trim();
  if (q.length < 2 || typeof db.entitiesAsync.listForAdmin !== 'function') {
    return res.json({ results: [] });
  }
  const typeFilter = String(req.query.type || 'all').trim();
  const rows = await db.entitiesAsync.listForAdmin({
    collectionId: collectionIdOf(req),
    q,
    type: typeFilter !== 'all' ? typeFilter : undefined,
    limit: 12,
    offset: 0
  });
  const results = await Promise.all((rows || []).map(async (entity) => {
    const [aliases, citations] = await Promise.all([
      db.entityAliasesAsync && db.entityAliasesAsync.getByEntityId ? db.entityAliasesAsync.getByEntityId(entity.id) : [],
      db.citationsAsync && db.citationsAsync.getByEntityId ? db.citationsAsync.getByEntityId(entity.id) : []
    ]);
    return {
      id: entity.id,
      canonical_name: entity.canonical_name,
      entity_type: entity.entity_type,
      description: entity.description || '',
      alias_count: Array.isArray(aliases) ? aliases.length : 0,
      citation_count: Array.isArray(citations) ? citations.length : 0,
      aliases: Array.isArray(aliases) ? aliases.slice(0, 3).map((alias) => alias.alias) : []
    };
  }));
  res.json({ results });
}));

// ── Authorities: bulk merge and delete (FR7) ─────────────────────────────────

// Accepts only this collection's manage authorities list; anything else
// (an /admin path, another collection, an absolute URL) falls back to it.
function authoritiesReturnTo(req) {
  const base = `${urlPrefixFor(collectionIdOf(req))}/authorities`;
  const candidate = String((req.body && req.body.returnTo) || '').trim();
  if (candidate === base || candidate.startsWith(base + '?')) return candidate;
  return base;
}

function assertWhollyInCollection(req) {
  const db = getDb();
  const collectionId = collectionIdOf(req);
  return async (authorityId) => {
    if (!(await db.collectionScopeAsync.authorityWhollyInCollection(authorityId, collectionId))) {
      throw new curationActions.NotInCollectionError();
    }
  };
}

router.post('/authorities/bulk/merge', express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const returnTo = authoritiesReturnTo(req);
  const ids = parseIdList(req.body.authority_ids);
  const targetAuthorityId = toPositiveInt(String(req.body.target_authority_id || '').trim());
  if (!targetAuthorityId) {
    return res.redirect(withQuery(returnTo, { error: 'Choose an authority to keep before merging.' }));
  }
  if (ids.length === 0) {
    return res.redirect(withQuery(returnTo, { error: 'Select at least one authority to merge.' }));
  }
  if (ids.length > BULK_CAP) {
    return res.redirect(withQuery(returnTo, { error: `Select no more than ${BULK_CAP} authorities at once.` }));
  }

  let result;
  try {
    result = await curationActions.mergeAuthorities({
      ids,
      targetAuthorityId,
      assertInScope: assertWhollyInCollection(req)
    });
  } catch (err) {
    if (err instanceof curationActions.NotInCollectionError) return sendNotFound(req, res);
    throw err;
  }
  if (!result.ok) return res.redirect(withQuery(returnTo, { error: result.error }));

  manageAudit(req, 'manage.authorities_bulk_merged', {
    targetAuthorityId,
    mergedAuthorityIds: result.mergeIds
  });
  return res.redirect(withQuery(returnTo, { bulkMerged: result.mergeIds.length }));
}));

router.post('/authorities/bulk/delete', express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const returnTo = authoritiesReturnTo(req);
  const ids = parseIdList(req.body.authority_ids);
  if (ids.length === 0) {
    return res.redirect(withQuery(returnTo, { error: 'Select at least one authority to delete.' }));
  }
  if (ids.length > BULK_CAP) {
    return res.redirect(withQuery(returnTo, { error: `Select no more than ${BULK_CAP} authorities at once.` }));
  }

  let result;
  try {
    result = await curationActions.deleteAuthorities({ ids, assertInScope: assertWhollyInCollection(req) });
  } catch (err) {
    if (err instanceof curationActions.NotInCollectionError) return sendNotFound(req, res);
    throw err;
  }

  manageAudit(req, 'manage.authorities_bulk_deleted', {
    requested: ids.length,
    deleted: result.deleted,
    authorityIds: ids
  });
  return res.redirect(withQuery(returnTo, { bulkDeleted: result.deleted }));
}));

module.exports = router;
