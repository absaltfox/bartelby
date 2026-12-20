'use strict';

const express = require('express');
const router = express.Router();
const { requireAdmin, buildAccessOpts } = require('../middleware/auth');
const { requireCurate, requireCurateAll } = require('../middleware/curator-permissions');
const db = require('../database/db');
const { CITATION_APPROVAL_STATUSES, EXTRACTION_METHODS, isValidExtractionMethod } = require('../utils/knowledge-approval');
const { asyncHandler } = require('../utils/async-handler');
const audit = require('../utils/audit-log');
const { flashesFromQuery } = require('../utils/flash-from-query');
const curationActions = require('../utils/knowledge-curation-actions');
const { buildReviewItem, buildCitationPreviewResponse } = require('../utils/knowledge-review-items');

// PR 4 — collection-scoped knowledge workbench.
// Per docs/superpowers/specs/2026-06-26-collection-scoped-knowledge-workbench-design.md
// § "Relaxed POST endpoints (explicit enumeration)", citation review POST
// handlers swap requireAdmin for requireCurate('citation', ...). All other
// routes keep requireAdmin; the previous top-level router.use(requireAdmin)
// is replaced with per-route gating so the relaxed POSTs can opt in
// individually.
//
// #125/#126: the review-item decoration and passage preview live in
// utils/knowledge-review-items.js and the action bodies in
// utils/knowledge-curation-actions.js, shared with the collection-scoped
// manage routes. This router passes its '/admin/knowledge' prefix and keeps
// its responses and audit events (FR9).

const PAGE_SIZE = 25;
const KNOWLEDGE_PREFIX = '/admin/knowledge';
const ALLOWED_SORTS = Object.freeze(['rare-type-first', 'newest', 'low-confidence-first']);
const ALLOWED_SOURCES = Object.freeze(Object.values(EXTRACTION_METHODS));
const SOURCE_OPTIONS = Object.freeze([
  { value: EXTRACTION_METHODS.LLM_AUTO, label: 'LLM (single doc)' },
  { value: EXTRACTION_METHODS.LLM_BATCH, label: 'LLM (batch)' },
  { value: EXTRACTION_METHODS.MANUAL, label: 'Manual (curator-authored)' },
  { value: EXTRACTION_METHODS.IMPORTED, label: 'Imported' }
]);
const SORT_OPTIONS = Object.freeze([
  { value: 'rare-type-first', label: 'Rare types first (kinship, claims, roles)' },
  { value: 'newest', label: 'Newest first' },
  { value: 'low-confidence-first', label: 'Low confidence first' }
]);

const REVIEW_KIND_OPTIONS = Object.freeze([
  { value: 'all', label: 'All evidence' },
  { value: 'date', label: 'Date evidence' },
  { value: 'relationship', label: 'Relationship evidence' },
  { value: 'entity', label: 'Entity evidence only' },
  { value: 'person', label: 'Person' },
  { value: 'place', label: 'Place' },
  { value: 'event', label: 'Event' },
  { value: 'organization', label: 'Organization' },
  { value: 'topic', label: 'Topic' },
  { value: 'artifact', label: 'Artifact' },
  { value: 'claim', label: 'Claim' },
  { value: 'document', label: 'Document' }
]);
const REVIEW_KIND_VALUES = new Set(REVIEW_KIND_OPTIONS.map((option) => option.value));

function knowledgePath(pathname, queryString) {
  return KNOWLEDGE_PREFIX + pathname + (queryString || '');
}

function graphStores() {
  return {
    entities: db.entitiesAsync || db.entities || null,
    citations: db.citationsAsync || db.citations || null,
    relationships: db.relationshipsAsync || db.relationships || null,
    entityAliases: db.entityAliasesAsync || db.entityAliases || null,
    authorities: db.authoritiesAsync || db.authorities || null,
    graphMaintenance: db.graphMaintenance || null,
  };
}

function parseId(value) {
  const id = parseInt(value, 10);
  return Number.isInteger(id) ? id : null;
}

function normalizeStatus(value) {
  if (value === CITATION_APPROVAL_STATUSES.APPROVED) return CITATION_APPROVAL_STATUSES.APPROVED;
  if (value === CITATION_APPROVAL_STATUSES.REJECTED) return CITATION_APPROVAL_STATUSES.REJECTED;
  if (value === 'all') return 'all';
  return CITATION_APPROVAL_STATUSES.PENDING;
}

function normalizeReviewKind(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized || normalized === 'all') return 'all';
  if (REVIEW_KIND_VALUES.has(normalized)) return normalized;
  return 'all';
}

function reviewKindLabel(value) {
  const normalized = normalizeReviewKind(value);
  const option = REVIEW_KIND_OPTIONS.find((entry) => entry.value === normalized);
  return option ? option.label : 'All evidence';
}

function normalizeStatusCounts(value = {}) {
  return {
    [CITATION_APPROVAL_STATUSES.PENDING]: Number(value[CITATION_APPROVAL_STATUSES.PENDING] || 0),
    [CITATION_APPROVAL_STATUSES.APPROVED]: Number(value[CITATION_APPROVAL_STATUSES.APPROVED] || 0),
    [CITATION_APPROVAL_STATUSES.REJECTED]: Number(value[CITATION_APPROVAL_STATUSES.REJECTED] || 0)
  };
}

function totalCountForStatus(statusCounts, status) {
  if (status === 'all') {
    return Object.values(statusCounts || {}).reduce((sum, count) => sum + Number(count || 0), 0);
  }
  return Number((statusCounts && statusCounts[status]) || 0);
}

function reviewRedirect(status, params = {}) {
  return knowledgePath('/review-extractions', appendQuery({
    status,
    ...params
  }));
}

function appendQuery(params = {}) {
  const url = new URL('http://localhost/admin/knowledge/review-extractions');
  Object.entries(params).forEach(([key, value]) => {
    if (value !== null && value !== undefined && value !== '') {
      url.searchParams.set(key, String(value));
    }
  });
  return url.search;
}

function requestWantsJson(req) {
  const accept = String(req.get('accept') || '').toLowerCase();
  const requestedWith = String(req.get('x-requested-with') || '').toLowerCase();
  return requestedWith === 'xmlhttprequest'
    || requestedWith === 'fetch'
    || accept.includes('application/json');
}

function reviewErrorResponse(req, res, status, page, reviewKind, message, code = 400) {
  if (requestWantsJson(req)) {
    return res.status(code).json({
      ok: false,
      error: message
    });
  }
  const redirectParams = {
    page,
    error: message
  };
  if (reviewKind && reviewKind !== 'all') {
    redirectParams.kind = reviewKind;
  }
  return res.redirect(reviewRedirect(status, redirectParams));
}

async function reviewSuccessResponse(req, res, stores, payload = {}) {
  const {
    status = CITATION_APPROVAL_STATUSES.PENDING,
    page = 1,
    reviewKind = 'all',
    redirectFlag = null,
    redirectValue = 1,
    message = 'Review action completed.',
    action = 'updated',
    citationId = null
  } = payload;

  if (!requestWantsJson(req)) {
    const redirectParams = { page };
    if (reviewKind && reviewKind !== 'all') {
      redirectParams.kind = reviewKind;
    }
    if (redirectFlag) {
      redirectParams[redirectFlag] = redirectValue;
    }
    return res.redirect(reviewRedirect(status, {
      ...redirectParams
    }));
  }

  const statusCounts = stores.citations && typeof stores.citations.getStatusCounts === 'function'
    ? normalizeStatusCounts(await stores.citations.getStatusCounts({ ...buildAccessOpts(req), reviewKind }))
    : normalizeStatusCounts();

  return res.json({
    ok: true,
    action,
    citationId,
    message,
    activeStatus: status,
    reviewKind,
    totalCount: totalCountForStatus(statusCounts, status),
    statusCounts
  });
}

router.get('/review-extractions', requireAdmin, asyncHandler(async (req, res) => {
  if (req.baseUrl === '/admin') {
    const queryString = req.originalUrl.includes('?')
      ? req.originalUrl.slice(req.originalUrl.indexOf('?'))
      : '';
    return res.redirect(knowledgePath('/review-extractions', queryString));
  }

  const stores = graphStores();
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const offset = (page - 1) * PAGE_SIZE;
  const status = normalizeStatus(req.query.status);
  const reviewKind = normalizeReviewKind(req.query.kind);
  const source = isValidExtractionMethod(req.query.source) ? req.query.source : null;

  // Sort: read ?sort=, persist to user preferences, fall back to preference then default
  const requestedSort = req.query.sort && ALLOWED_SORTS.includes(req.query.sort) ? req.query.sort : null;
  const prefs = req.user ? await db.usersAsync.getPreferences(req.user.id) : {};
  const sort = requestedSort
    || (ALLOWED_SORTS.includes(prefs.reviewExtractionsSort) ? prefs.reviewExtractionsSort : 'rare-type-first');
  if (requestedSort && req.user && prefs.reviewExtractionsSort !== requestedSort) {
    await db.usersAsync.setPreferences(req.user.id, { reviewExtractionsSort: requestedSort });
  }

  const [citations, statusCounts] = stores.citations && typeof stores.citations.getStatusCounts === 'function'
    ? await Promise.all([
      typeof stores.citations.list === 'function'
        ? stores.citations.list(status, PAGE_SIZE, offset, { ...buildAccessOpts(req), reviewKind, sort, source })
        : (status === 'all'
          ? stores.citations.getByStatus(CITATION_APPROVAL_STATUSES.PENDING, 5000, { ...buildAccessOpts(req), reviewKind, source }).then(async (pending) => {
            const [approved, rejected] = await Promise.all([
              stores.citations.getByStatus(CITATION_APPROVAL_STATUSES.APPROVED, 5000, { ...buildAccessOpts(req), reviewKind, source }),
              stores.citations.getByStatus(CITATION_APPROVAL_STATUSES.REJECTED, 5000, { ...buildAccessOpts(req), reviewKind, source })
            ]);
            return [...pending, ...approved, ...rejected].sort((a, b) => {
              return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
            }).slice(offset, offset + PAGE_SIZE);
          })
          : stores.citations.getByStatus(status, PAGE_SIZE, { ...buildAccessOpts(req), reviewKind, source })),
      stores.citations.getStatusCounts({ ...buildAccessOpts(req), reviewKind })
    ])
    : [[], {
      [CITATION_APPROVAL_STATUSES.PENDING]: 0,
      [CITATION_APPROVAL_STATUSES.APPROVED]: 0,
      [CITATION_APPROVAL_STATUSES.REJECTED]: 0
    }];
  const normalizedStatusCounts = normalizeStatusCounts(statusCounts);
  const totalCount = totalCountForStatus(normalizedStatusCounts, status);
  const reviewItems = citations.map((citation) => buildReviewItem(citation, status, page, reviewKind, { urlPrefix: KNOWLEDGE_PREFIX }));

  res.render('admin/review-extractions', {
    pageTitle: 'Review Extractions',
    citations,
    reviewItems,
    currentPage: page,
    totalPages: Math.max(1, Math.ceil(totalCount / PAGE_SIZE)),
    totalCount,
    approvalStatus: status,
    reviewKind,
    reviewKindLabel: reviewKindLabel(reviewKind),
    reviewKindOptions: REVIEW_KIND_OPTIONS,
    sort,
    sorts: ALLOWED_SORTS,
    sortOptions: SORT_OPTIONS,
    source,
    sources: ALLOWED_SOURCES,
    sourceOptions: SOURCE_OPTIONS,
    statusCounts: normalizedStatusCounts,
    graphReady: !!stores.citations,
    graphNotice: stores.citations ? null : 'Knowledge graph citation helpers are not wired yet.',
    activeKnowledgePage: 'review-extractions',
    flashes: flashesFromQuery(req.query, ['confirmed', 'rejected', 'deleted'])
  });
}));

router.get('/review-extractions/:id/preview', requireAdmin, asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);

  if (!id) {
    return res.status(400).json({ ok: false, error: 'Invalid extraction citation id.' });
  }

  const { status, body } = await buildCitationPreviewResponse(id);
  return res.status(status).json(body);
}));

router.get('/review-extractions/audit-verbatim', requireAdmin, asyncHandler(async (req, res) => {
  const rows = await db.allAsync(`
    SELECT c.id, c.document_id, c.transcript_id, c.passage_text, d.title AS document_title, t.content AS transcript_content
    FROM citations c
    JOIN transcripts t ON t.id = c.transcript_id
    LEFT JOIN documents d ON d.id = c.document_id
    WHERE c.passage_text IS NOT NULL
      AND TRIM(c.passage_text) != ''
    ORDER BY c.created_at DESC
    LIMIT 5000
  `);
  // buildCitationExcerpt stores excerpts with collapsed whitespace and '...'
  // affixes; compare on the same normalization so the audit flags real
  // contamination, not formatting. Review finding R11.
  const collapse = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const samples = [];
  let mismatchCount = 0;
  for (const row of rows) {
    const transcriptText = collapse(row.transcript_content);
    const passageText = collapse(
      String(row.passage_text || '').replace(/^\.\.\./, '').replace(/\.\.\.$/, '')
    );
    if (!passageText || transcriptText.includes(passageText)) continue;
    mismatchCount += 1;
    if (samples.length < 50) {
      samples.push({
        citationId: row.id,
        documentId: row.document_id,
        transcriptId: row.transcript_id,
        documentTitle: row.document_title,
        passageText: row.passage_text
      });
    }
  }
  res.json({
    ok: true,
    checked: rows.length,
    mismatchCount,
    samples
  });
}));

// ─── Bulk actions ────────────────────────────────────────────────────────────
// NOTE: These bulk routes MUST be registered BEFORE the per-row /:id/{confirm,reject,delete}
// routes. Otherwise Express's first-match-wins routing dispatches
// /review-extractions/bulk/reject to /review-extractions/:id/reject with id='bulk'.

const BULK_CAP = 200;

function parseBulkIds(req) {
  // Filter to positive integers: Number(null) === 0 and Number.isInteger(0)
  // is true, so the previous filter (Number.isInteger only) silently let
  // null/0 array elements through, inflating counts on no-op calls. Per
  // final-review finding on bundle commit f0ead78.
  const ids = Array.isArray(req.body?.ids)
    ? req.body.ids.map(Number).filter((id) => Number.isInteger(id) && id > 0)
    : [];
  return ids;
}

// The bulk bodies live in utils/knowledge-curation-actions.js, shared with
// the collection-scoped manage routes (#125, Q1 A); responses and audit
// events here are unchanged (FR9).
router.post('/review-extractions/bulk/approve', express.json(), requireCurateAll('citation', 'ids'), asyncHandler(async (req, res) => {
  const ids = parseBulkIds(req);
  if (ids.length === 0) return res.status(400).json({ error: 'No ids provided' });
  if (ids.length > BULK_CAP) return res.status(400).json({ error: `Too many ids (cap ${BULK_CAP})` });
  const stores = graphStores();
  if (!stores.citations) {
    return res.status(503).json({ error: 'Knowledge graph citation helpers are not wired yet.' });
  }
  const { count } = await curationActions.bulkCitations('approve', ids, { userId: req.user.id });
  audit.log('admin.citations_bulk_approved', { ...audit.reqContext(req), ids, count });
  res.json({ success: true, count });
}));

router.post('/review-extractions/bulk/reject', express.json(), requireCurateAll('citation', 'ids'), asyncHandler(async (req, res) => {
  const ids = parseBulkIds(req);
  if (ids.length === 0) return res.status(400).json({ error: 'No ids provided' });
  if (ids.length > BULK_CAP) return res.status(400).json({ error: `Too many ids (cap ${BULK_CAP})` });
  const stores = graphStores();
  if (!stores.citations) {
    return res.status(503).json({ error: 'Knowledge graph citation helpers are not wired yet.' });
  }
  const { count } = await curationActions.bulkCitations('reject', ids, { userId: req.user.id });
  audit.log('admin.citations_bulk_rejected', { ...audit.reqContext(req), ids, count });
  res.json({ success: true, count });
}));

router.post('/review-extractions/bulk/delete', express.json(), requireCurateAll('citation', 'ids'), asyncHandler(async (req, res) => {
  const ids = parseBulkIds(req);
  if (ids.length === 0) return res.status(400).json({ error: 'No ids provided' });
  if (ids.length > BULK_CAP) return res.status(400).json({ error: `Too many ids (cap ${BULK_CAP})` });
  const stores = graphStores();
  if (!stores.graphMaintenance) {
    return res.status(503).json({ error: 'Extraction evidence delete is not wired yet.' });
  }
  // Deletion goes through the same orphan cleanup the rerun reset uses, so
  // deleting an entity's last citation doesn't strand an evidence-less
  // entity in admin listings and suggestion input. Review finding R12.
  const { count } = await curationActions.bulkCitations('delete', ids);
  audit.log('admin.citations_bulk_deleted', { ...audit.reqContext(req), ids, count });
  res.json({ success: true, count });
}));

router.post('/review-extractions/:id/confirm', express.urlencoded({ extended: false }), requireCurate('citation', 'id'), asyncHandler(async (req, res) => {
  const stores = graphStores();
  const id = parseId(req.params.id);
  const status = normalizeStatus(req.body.status);
  const reviewKind = normalizeReviewKind(req.body.kind);
  const page = Math.max(1, parseInt(req.body.page, 10) || 1);
  if (!id) {
    return reviewErrorResponse(req, res, status, page, reviewKind, 'Invalid extraction citation id.');
  }

  if (!stores.citations || typeof stores.citations.approve !== 'function') {
    return reviewErrorResponse(req, res, status, page, reviewKind, 'Extraction review confirm is not wired yet.', 503);
  }

  try {
    await curationActions.confirmCitation({ id, userId: req.user.id });
    return reviewSuccessResponse(req, res, stores, {
      status,
      page,
      reviewKind,
      action: 'approved',
      citationId: id,
      message: 'Citation approved.',
      redirectFlag: 'confirmed'
    });
  } catch (err) {
    return reviewErrorResponse(req, res, status, page, reviewKind, err.message, 500);
  }
}));

router.post('/review-extractions/:id/reject', express.urlencoded({ extended: false }), requireCurate('citation', 'id'), asyncHandler(async (req, res) => {
  const stores = graphStores();
  const id = parseId(req.params.id);
  const status = normalizeStatus(req.body.status);
  const reviewKind = normalizeReviewKind(req.body.kind);
  const page = Math.max(1, parseInt(req.body.page, 10) || 1);
  if (!id) {
    return reviewErrorResponse(req, res, status, page, reviewKind, 'Invalid extraction citation id.');
  }

  if (!stores.citations || typeof stores.citations.reject !== 'function') {
    return reviewErrorResponse(req, res, status, page, reviewKind, 'Extraction review reject is not wired yet.', 503);
  }

  try {
    await curationActions.rejectCitation({ id, userId: req.user.id });
    return reviewSuccessResponse(req, res, stores, {
      status,
      page,
      reviewKind,
      action: 'rejected',
      citationId: id,
      message: 'Citation rejected.',
      redirectFlag: 'rejected'
    });
  } catch (err) {
    return reviewErrorResponse(req, res, status, page, reviewKind, err.message, 500);
  }
}));

router.post('/review-extractions/:id/delete', express.urlencoded({ extended: false }), requireCurate('citation', 'id'), asyncHandler(async (req, res) => {
  const stores = graphStores();
  const id = parseId(req.params.id);
  const status = normalizeStatus(req.body.status);
  const reviewKind = normalizeReviewKind(req.body.kind);
  const page = Math.max(1, parseInt(req.body.page, 10) || 1);
  if (!id) {
    return reviewErrorResponse(req, res, status, page, reviewKind, 'Invalid extraction citation id.');
  }

  if (!stores.graphMaintenance) {
    return reviewErrorResponse(req, res, status, page, reviewKind, 'Extraction evidence delete is not wired yet.', 503);
  }

  try {
    const result = await curationActions.deleteCitation({ id });
    if (!result.ok) {
      return reviewErrorResponse(req, res, status, page, reviewKind, result.error, result.status);
    }
    return reviewSuccessResponse(req, res, stores, {
      status,
      page,
      reviewKind,
      action: 'deleted',
      citationId: id,
      message: 'Citation deleted.',
      redirectFlag: 'deleted'
    });
  } catch (err) {
    return reviewErrorResponse(req, res, status, page, reviewKind, err.message, 500);
  }
}));


module.exports = router;
