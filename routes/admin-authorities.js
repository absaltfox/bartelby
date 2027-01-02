'use strict';

const express = require('express');
const router = express.Router();
const { requireAdmin } = require('../middleware/auth');
const { requireCurate, requireCurateAll } = require('../middleware/curator-permissions');
const db = require('../database/db');
const { asyncHandler } = require('../utils/async-handler');
const audit = require('../utils/audit-log');
const logger = require('../utils/logger');
const { describeError } = require('../utils/error-detail');
const { flashesFromQuery } = require('../utils/flash-from-query');
const curationActions = require('../utils/knowledge-curation-actions');

// PR 4 — collection-scoped knowledge workbench.
// Per docs/superpowers/specs/2026-06-26-collection-scoped-knowledge-workbench-design.md
// § "Relaxed POST endpoints (explicit enumeration)" and § "Authority
// asymmetry", entity-side authority actions (approve / reject
// suggestions, unlink / reassign entity members, disambiguation
// approve / new-authority) gate on requireCurate(...). Authority-side
// mutations — merge, rename, delete, bulk-delete, bulk-merge, generic
// terms, backfill, and the suggestion-jobs triggers — stay admin-only
// per the spec's hard split. The router-wide requireAdmin gate is
// replaced with per-route gating to allow individual POSTs to opt in.

const PAGE_SIZE = 25;
const SUGGESTIONS_PAGE_SIZE = 25;

const KNOWN_MATCH_METHODS = ['exact_canonical', 'embedding', 'fuzzy_canonical', 'member_exact'];

// The only status values the suggestions queue understands, matching the
// filter tabs in views/admin/authority-suggestions.ejs and the contract
// documented in views/partials/knowledge/authority-suggestions-list.ejs.
//
// routes/manage-knowledge.js:218 hand-maintains the same four values for the
// collection-scoped twin, and :151 does likewise for citation review. The
// three copies are not shared code and already normalize differently (this one
// String()s and trims first), so treat "they agree" as something to re-check
// when editing, not as something enforced.
const SUGGESTION_STATUSES = ['pending', 'approved', 'rejected', 'all'];

// Allowlist rather than pass ?status= through. An unknown value used to reach
// the view verbatim, where the bootstrap payload interpolated it into a
// <script> block; see docs/ui-template-standards.md § JSON bootstrap payloads
// must escape `<`. The templates now escape as well — this is the route-side
// half of that pair, not a substitute for it.
function parseSuggestionStatus(req) {
  const raw = String(req.query.status || '').trim();
  return SUGGESTION_STATUSES.includes(raw) ? raw : 'pending';
}

function parseMatchMethod(req) {
  // Legacy support: ?nameSignal=exact → matchMethod=exact_canonical
  if (req.query.nameSignal === 'exact' && !req.query.matchMethod) {
    return ['exact_canonical'];
  }
  const raw = String(req.query.matchMethod || '').trim();
  if (!raw) return [];
  const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
  return parts.filter(m => KNOWN_MATCH_METHODS.includes(m));
}

function graphStores() {
  return {
    authorities: db.authoritiesAsync || db.authorities || null,
    authorityLinkSuggestions: db.authorityLinkSuggestionsAsync || db.authorityLinkSuggestions || null,
    authorityResolutionJobs: db.authorityResolutionJobsAsync || db.authorityResolutionJobs || null,
    authorityGenericTerms: db.authorityGenericTermsAsync || db.authorityGenericTerms || null,
    settings: db.settingsAsync || db.settings || null,
    entities: db.entitiesAsync || db.entities || null,
    entityAliases: db.entityAliasesAsync || db.entityAliases || null,
    relationships: db.relationshipsAsync || db.relationships || null,
    citations: db.citationsAsync || db.citations || null
  };
}

async function getAuthorityGenericTermSettings(settingsStore) {
  const defaults = {
    authority_generic_learning_enabled: '1',
    authority_generic_learning_min_rejections: '3',
    authority_generic_learning_min_seen: '5'
  };
  if (!settingsStore || !settingsStore.get) return defaults;

  const entries = await Promise.all(Object.keys(defaults).map(async (key) => {
    const value = await settingsStore.get(key);
    return [key, value == null || value === '' ? defaults[key] : value];
  }));
  return Object.fromEntries(entries);
}

function genericTermsPath(params = {}) {
  const query = new URLSearchParams();
  if (params.status && params.status !== 'all') query.set('status', params.status);
  return knowledgePath('/authorities/generic-terms', query.toString() ? '?' + query.toString() : '');
}

function knowledgePath(pathname, queryString) {
  return '/admin/knowledge' + pathname + (queryString || '');
}

function suggestionsPath(params = {}) {
  const query = new URLSearchParams();
  query.set('status', params.status || 'pending');
  if (params.nameSignal) query.set('nameSignal', params.nameSignal);
  if (params.matchMethod) query.set('matchMethod', params.matchMethod);
  if (params.page && params.page > 1) query.set('page', String(params.page));
  return knowledgePath('/authorities/suggestions', '?' + query.toString());
}

function normalizeReturnTo(value, fallbackPath) {
  const candidate = String(value || '').trim();
  if (!candidate || !candidate.startsWith('/admin')) return fallbackPath;
  return candidate;
}

function appendRedirectParams(basePath, params) {
  const url = new URL(basePath, 'http://localhost');
  Object.entries(params || {}).forEach(([key, value]) => {
    if (value !== null && value !== undefined && value !== '') {
      url.searchParams.set(key, String(value));
    }
  });
  return url.pathname + url.search + url.hash;
}

function parseIdList(value) {
  const raw = Array.isArray(value) ? value : (value != null ? [value] : []);
  return [...new Set(raw.map((id) => parseInt(id, 10)).filter(Number.isInteger))];
}

function authorityListPath(params = {}) {
  const query = new URLSearchParams();
  if (params.q) query.set('q', params.q);
  if (params.type) query.set('type', params.type);
  if (params.sort && params.sort !== 'name') query.set('sort', params.sort);
  if (params.direction && params.direction !== 'asc') query.set('direction', params.direction);
  if (params.page && Number(params.page) > 1) query.set('page', String(params.page));
  return knowledgePath('/authorities', query.toString() ? '?' + query.toString() : '');
}

function parseJsonMaybe(value) {
  if (!value || typeof value !== 'string') return value || {};
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function groupRowsByKey(rows, key) {
  const grouped = {};
  (rows || []).forEach((row) => {
    const value = row && row[key];
    if (value === null || value === undefined) return;
    const groupKey = String(value);
    if (!grouped[groupKey]) grouped[groupKey] = [];
    grouped[groupKey].push(row);
  });
  return grouped;
}

function uniqueCount(rows, key) {
  return new Set((rows || []).map((row) => row && row[key]).filter(Boolean)).size;
}

async function buildAuthorityDetailViewModel(authorityId) {
  const stores = graphStores();
  const members = stores.authorities && stores.authorities.getMembers
    ? await stores.authorities.getMembers(authorityId, 1000)
    : [];
  const memberIds = members.map((row) => row.id);

  const [aliases, citations, relationships] = await Promise.all([
    stores.authorities && stores.authorities.getMemberAliases
      ? stores.authorities.getMemberAliases(authorityId, 500)
      : [],
    stores.citations && stores.citations.getByEntityIds
      ? stores.citations.getByEntityIds(memberIds, { approvalStatus: 'approved' })
      : [],
    stores.relationships && stores.relationships.getByEntityIds
      ? stores.relationships.getByEntityIds(memberIds)
      : []
  ]);

  const relationshipIds = [...new Set((relationships || []).map((row) => row.id).filter(Boolean))];
  const relationshipCitations = stores.citations && stores.citations.getByRelationshipIds
    ? await stores.citations.getByRelationshipIds(relationshipIds, { approvalStatus: 'approved' })
    : [];

  const citationsByEntityId = groupRowsByKey(citations, 'entity_id');
  const relationshipEvidenceById = groupRowsByKey(relationshipCitations, 'relationship_id');
  const relationshipsByEntityId = {};
  (relationships || []).forEach((relationship) => {
    [relationship.source_entity_id, relationship.target_entity_id].forEach((entityId) => {
      if (!memberIds.includes(entityId)) return;
      const key = String(entityId);
      if (!relationshipsByEntityId[key]) relationshipsByEntityId[key] = [];
      if (!relationshipsByEntityId[key].some((row) => row.id === relationship.id)) {
        relationshipsByEntityId[key].push({
          ...relationship,
          evidence: relationshipEvidenceById[String(relationship.id)] || []
        });
      }
    });
  });

  const membersWithStats = members.map((member) => {
    const memberCitations = citationsByEntityId[String(member.id)] || [];
    const memberRelationships = relationshipsByEntityId[String(member.id)] || [];
    // Evidence hint: identify the document with the most citations of this
    // specific member entity, so a member list of homonyms (five "British
    // Columbia" entries) can be visually disambiguated by where they're
    // mentioned. document_title is already joined onto citation rows in
    // knowledge-graph.js § citations.getByEntityIds — no extra query.
    const docCounts = new Map();
    memberCitations.forEach((cite) => {
      if (!cite.document_id || !cite.document_title) return;
      const key = String(cite.document_id);
      const prior = docCounts.get(key) || { title: cite.document_title, count: 0 };
      prior.count += 1;
      docCounts.set(key, prior);
    });
    let topDocument = null;
    docCounts.forEach((value) => {
      if (!topDocument || value.count > topDocument.count) topDocument = value;
    });
    return {
      ...member,
      properties: parseJsonMaybe(member.properties),
      citation_count: memberCitations.length,
      relationship_count: memberRelationships.length,
      document_count: uniqueCount(memberCitations, 'document_id'),
      top_document_title: topDocument ? topDocument.title : null,
      top_document_share: topDocument && memberCitations.length
        ? topDocument.count / memberCitations.length
        : null
    };
  });

  // Phase 4 slice 4: authority-level sentiment rollup. authority_id
  // joins through entities.authority_id so every annotation involving
  // any member entity is captured. Helper logs + soft-fails on error.
  const panel = await db.loadSentimentEntityPanel(
    { isAdmin: true },
    { authority_id: authorityId },
    { limit: 5 }
  );
  const sentimentSummary = panel.summary;
  const sentimentList = panel.recent;

  return {
    members: membersWithStats,
    aliases,
    citations,
    relationships,
    relationshipCitations,
    sentimentSummary,
    sentimentList,
    workspace: {
      members: membersWithStats,
      citationsByEntityId,
      relationshipsByEntityId,
      summary: {
        memberCount: members.length,
        aliasCount: (aliases || []).length,
        citationCount: (citations || []).length,
        relationshipCount: relationshipIds.length,
        documentCount: uniqueCount(citations, 'document_id')
      }
    }
  };
}

// Suggestion card decoration moved to utils/knowledge-curation-actions.js so
// the manage queue and its context endpoint decorate the same way (#125).
const { decorateSuggestionsDisplay } = curationActions;

async function buildAuthorityRows(authorities) {
  const stores = graphStores();
  return await Promise.all((authorities || []).map(async (authority) => {
    const members = stores.authorities && stores.authorities.getMembers
      ? await stores.authorities.getMembers(authority.id, 100)
      : [];
    const citations = stores.citations && stores.citations.getByEntityIds
      ? await stores.citations.getByEntityIds(members.map((row) => row.id), { approvalStatus: 'approved' })
      : [];
    const documentCount = new Set((citations || []).map((row) => row.document_id).filter(Boolean)).size;
    return {
      ...authority,
      properties: parseJsonMaybe(authority.properties),
      member_count: members.length,
      document_count: documentCount
    };
  }));
}

function normalizeAuthoritySort(value) {
  return ['name', 'type', 'members', 'documents'].includes(value) ? value : 'name';
}

function normalizeSortDirection(value) {
  return String(value || '').toLowerCase() === 'desc' ? 'desc' : 'asc';
}

router.get('/api/search', requireAdmin, asyncHandler(async (req, res) => {
  const stores = graphStores();
  const q = String(req.query.q || '').trim();
  const typeFilter = String(req.query.type || '').trim();
  if (!stores.authorities || q.length < 2) {
    return res.json({ results: [] });
  }

  const rows = await stores.authorities.search(q, 12, {
    authorityType: typeFilter || null
  });
  const results = await buildAuthorityRows(rows);
  return res.json({ results });
}));

router.post('/backfill', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const stores = graphStores();
  const unresolvedIds = [];
  let offset = 0;
  const pageSize = 500;
  while (true) {
    const page = await stores.entities.getAll(pageSize, offset);
    if (!page.length) break;
    page.forEach((entity) => {
      if (!Number.isInteger(entity.authority_id)) {
        unresolvedIds.push(entity.id);
      }
    });
    offset += page.length;
    if (page.length < pageSize) break;
  }

  if (!unresolvedIds.length) {
    return res.redirect(knowledgePath('/?queuedBackfill=0'));
  }

  let queuedJobs = 0;
  const batchSize = 100;
  for (let i = 0; i < unresolvedIds.length; i += batchSize) {
    await stores.authorityResolutionJobs.create({
      entityIds: unresolvedIds.slice(i, i + batchSize),
      batchSize,
      requestedByUserId: req.user.id
    });
    queuedJobs += 1;
  }

  return res.redirect(knowledgePath(`/?queuedBackfill=${queuedJobs}`));
}));

router.get('/suggestions', requireAdmin, asyncHandler(async (req, res) => {
  const stores = graphStores();
  const status = parseSuggestionStatus(req);
  const matchMethodFilter = parseMatchMethod(req);
  const orderExactFirst = status === 'pending' && (matchMethodFilter.length === 0 || matchMethodFilter.includes('exact_canonical'));

  // Fetch stats for the header before the main query.
  // Per docs/knowledge-graph-design.md, curators need queue scale on load.
  const suggestionStats = stores.authorityLinkSuggestions && stores.authorityLinkSuggestions.getStatusCounts
    ? await stores.authorityLinkSuggestions.getStatusCounts()
    : { pending: 0, approved: 0, rejected: 0, byMethod: [] };

  // U3.1/U3.4: pending queue uses grouped lister so entities with ≥2 pending
  // suggestions become a single decision unit. Non-pending statuses use the
  // flat list (no grouping needed for approved/rejected review).
  // Per docs/reviews/2026-05-31-entity-extraction-historian-lens.md U3.1, U3.4.
  let displaySuggestions = [];
  let decisionUnits = null;
  let totalGroups = 0;
  let totalSingles = 0;
  let totalUnits = 0;
  let groupedTruncated = false;
  let nextCursor = null;

  // Grouped-queue pagination — the store already accepts offset; the
  // route now wires ?page=N to it. Per docs/ui-template-standards.md
  // § Queue page and knowledge-graph.js:1436 (grouped pagination
  // follow-up).
  const pageParam = parseInt(req.query.page, 10);
  const currentPage = Number.isInteger(pageParam) && pageParam > 0 ? pageParam : 1;
  let totalPages = 1;

  if (status === 'pending' && stores.authorityLinkSuggestions && stores.authorityLinkSuggestions.listPendingGrouped) {
    const grouped = await stores.authorityLinkSuggestions.listPendingGrouped({
      matchMethodFilter,
      limit: SUGGESTIONS_PAGE_SIZE,
      offset: (currentPage - 1) * SUGGESTIONS_PAGE_SIZE
    });
    decisionUnits = grouped.decisionUnits;
    totalGroups = grouped.totalGroups;
    totalSingles = grouped.totalSingles;
    totalUnits = grouped.totalUnits;
    groupedTruncated = !!grouped.truncated;
    totalPages = Math.max(1, Math.ceil(totalUnits / SUGGESTIONS_PAGE_SIZE));

    // Flatten singles for the display decoration path used by the existing view.
    const singleRows = grouped.decisionUnits
      .filter(u => u.type === 'single')
      .map(u => u.suggestion);
    displaySuggestions = decorateSuggestionsDisplay(singleRows);
  } else {
    const suggestions = stores.authorityLinkSuggestions
      ? await stores.authorityLinkSuggestions.list(status, SUGGESTIONS_PAGE_SIZE, {
        matchMethodFilter,
        orderExactFirst
      })
      : [];
    displaySuggestions = decorateSuggestionsDisplay(suggestions);

    const last = displaySuggestions[displaySuggestions.length - 1];
    nextCursor = displaySuggestions.length === SUGGESTIONS_PAGE_SIZE && last
      ? {
        beforeCreatedAt: last.created_at,
        beforeId: last.id,
        beforeExactNameMatch: orderExactFirst ? (last.exact_name_match ? 1 : 0) : null
      }
      : null;
  }

  res.render('admin/authority-suggestions', {
    pageTitle: 'Authority Suggestions',
    suggestionStats,
    suggestions: displaySuggestions,
    decisionUnits,
    totalGroups,
    totalSingles,
    totalUnits,
    groupedTruncated,
    groupedTotalUnits: totalUnits,
    status,
    matchMethodFilter,
    knownMatchMethods: KNOWN_MATCH_METHODS,
    nextCursor,
    pageSize: SUGGESTIONS_PAGE_SIZE,
    currentPage,
    totalPages,
    suggestionsPath,
    activeKnowledgePage: 'authority-suggestions'
  });
}));

router.get('/suggestions.json', requireAdmin, asyncHandler(async (req, res) => {
  const stores = graphStores();
  if (!stores.authorityLinkSuggestions) return res.json({ suggestions: [], nextCursor: null });

  const status = parseSuggestionStatus(req);
  const matchMethodFilter = parseMatchMethod(req);
  const orderExactFirst = status === 'pending' && (matchMethodFilter.length === 0 || matchMethodFilter.includes('exact_canonical'));
  const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 25, 100));

  const beforeCreatedAt = req.query.beforeCreatedAt ? String(req.query.beforeCreatedAt) : null;
  const beforeId = parseInt(req.query.beforeId, 10);
  const beforeExactNameMatch = parseInt(req.query.beforeExactNameMatch, 10);
  const cursor = beforeCreatedAt && Number.isInteger(beforeId)
    ? { beforeCreatedAt, beforeId, beforeExactNameMatch }
    : null;

  const suggestions = decorateSuggestionsDisplay(await stores.authorityLinkSuggestions.list(status, limit, {
    cursor,
    matchMethodFilter,
    orderExactFirst
  }));
  const last = suggestions[suggestions.length - 1];
  const nextCursor = suggestions.length === limit && last
    ? {
      beforeCreatedAt: last.created_at,
      beforeId: last.id,
      beforeExactNameMatch: orderExactFirst ? (last.exact_name_match ? 1 : 0) : null
    }
    : null;

  res.json({ suggestions, nextCursor });
}));

router.get('/suggestions/context.json', requireAdmin, asyncHandler(async (req, res) => {
  const stores = graphStores();
  if (!stores.authorityLinkSuggestions) return res.json({ suggestions: [] });

  const ids = parseIdList(String(req.query.ids || '').split(',')).slice(0, 100);
  if (!ids.length) return res.json({ suggestions: [] });

  const rows = stores.authorityLinkSuggestions.getByIds
    ? await stores.authorityLinkSuggestions.getByIds(ids, { includeContext: true })
    : [];
  res.json({ suggestions: decorateSuggestionsDisplay(rows) });
}));

// The suggestion action bodies live in utils/knowledge-curation-actions.js,
// shared with the collection-scoped manage routes (#125, Q1 A); responses
// and audit events here are unchanged (FR9).
router.post('/suggestions/bulk/approve', express.json(), requireCurateAll('authoritySuggestion', 'ids'), asyncHandler(async (req, res) => {
  const rawIds = Array.isArray(req.body.ids) ? req.body.ids : [];
  const ids = rawIds.map(Number).filter(Number.isInteger);
  if (ids.length === 0) return res.status(400).json({ error: 'No ids provided.' });
  if (ids.length > 200) return res.status(400).json({ error: 'Too many ids — limit 200 per request.' });

  const { results, removedIds, succeeded } = await curationActions.bulkSuggestions('approve', ids, { userId: req.user.id });

  audit.log('admin.authority_suggestions_bulk_approved', {
    ...audit.reqContext(req),
    requested: ids.length,
    succeeded,
    removedIds
  });

  res.json({ results, removedIds });
}));

router.post('/suggestions/bulk/reject', express.json(), requireCurateAll('authoritySuggestion', 'ids'), asyncHandler(async (req, res) => {
  const rawIds = Array.isArray(req.body.ids) ? req.body.ids : [];
  const ids = rawIds.map(Number).filter(Number.isInteger);
  if (ids.length === 0) return res.status(400).json({ error: 'No ids provided.' });
  if (ids.length > 200) return res.status(400).json({ error: 'Too many ids — limit 200 per request.' });

  const { results, removedIds, succeeded } = await curationActions.bulkSuggestions('reject', ids, { userId: req.user.id });

  audit.log('admin.authority_suggestions_bulk_rejected', {
    ...audit.reqContext(req),
    requested: ids.length,
    succeeded,
    removedIds
  });

  res.json({ results, removedIds });
}));

router.post('/suggestions/:id/approve', express.json(), requireCurate('authoritySuggestion', 'id'), asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id.' });

  const result = await curationActions.approveSuggestion({ id, userId: req.user.id });
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  const { suggestion, removedSiblingIds } = result;

  audit.log('admin.authority_suggestion_approved', {
    ...audit.reqContext(req),
    suggestionId: id,
    entityId: suggestion.entity_id,
    suggestedAuthorityId: suggestion.suggested_authority_id,
    removedSiblingIds
  });

  res.json({ success: true, suggestionId: id, removedSiblingIds });
}));

router.post('/suggestions/:id/reject', express.json(), requireCurate('authoritySuggestion', 'id'), asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id.' });

  const result = await curationActions.rejectSuggestion({ id, userId: req.user.id });
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  const { suggestion } = result;

  audit.log('admin.authority_suggestion_rejected', {
    ...audit.reqContext(req),
    suggestionId: id,
    entityId: suggestion.entity_id,
    suggestedAuthorityId: suggestion.suggested_authority_id
  });

  res.json({ success: true, suggestionId: id });
}));

router.get('/generic-terms', requireAdmin, asyncHandler(async (req, res) => {
  const stores = graphStores();
  if (!stores.authorityGenericTerms) {
    return res.status(404).render('error', { pageTitle: 'Not Found', message: 'Generic terms are unavailable.' });
  }
  // Deliberately not allowlisted, unlike parseSuggestionStatus above:
  // views/admin/authority-generic-terms.ejs has no <script> block and renders
  // this only through escaped `<%= %>`, so it is not an injection sink. An
  // unknown value reaches `WHERE status = ?` and yields an empty list, which
  // is the pre-existing behaviour. Worth tightening (it round-trips through
  // hidden form inputs and reaches an <h2> at views/admin/authority-generic-
  // terms.ejs:94), but that is a separate change from the #83 security fix.
  const status = String(req.query.status || 'suggested').trim() || 'suggested';
  const terms = await stores.authorityGenericTerms.list(status, { limit: 500 });
  const settings = await getAuthorityGenericTermSettings(stores.settings);
  res.render('admin/authority-generic-terms', {
    pageTitle: 'Generic Authority Terms',
    activeKnowledgePage: 'authority-generic-terms',
    terms,
    status,
    settings,
    genericTermsPath,
    error: req.query.error || null,
    saved: req.query.saved || null
  });
}));

router.post('/generic-terms', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const stores = graphStores();
  const term = String(req.body.term || '').trim();
  const entityType = String(req.body.entity_type || '').trim() || null;
  const notes = String(req.body.notes || '').trim() || null;
  if (!term) {
    return res.redirect(appendRedirectParams(genericTermsPath({ status: 'active' }), { error: 'Enter a generic term.' }));
  }
  try {
    await stores.authorityGenericTerms.createManual({
      term,
      entity_type: entityType,
      notes,
      userId: req.user.id,
      status: 'active'
    });
    audit.log('admin.authority_generic_term_created', {
      ...audit.reqContext(req),
      term,
      entityType
    });
    res.redirect(appendRedirectParams(genericTermsPath({ status: 'active' }), { saved: 1 }));
  } catch (err) {
    res.redirect(appendRedirectParams(genericTermsPath({ status: 'active' }), { error: err.message }));
  }
}));

router.post('/generic-terms/settings', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const stores = graphStores();
  if (stores.settings && stores.settings.set) {
    await stores.settings.set('authority_generic_learning_enabled', req.body.authority_generic_learning_enabled === 'on' ? '1' : '0');
    await stores.settings.set('authority_generic_learning_min_rejections', String(Math.max(parseInt(req.body.authority_generic_learning_min_rejections, 10) || 3, 1)));
    await stores.settings.set('authority_generic_learning_min_seen', String(Math.max(parseInt(req.body.authority_generic_learning_min_seen, 10) || 5, 1)));
  }
  res.redirect(appendRedirectParams(genericTermsPath({ status: String(req.body.status || 'suggested') }), { saved: 1 }));
}));

router.post('/generic-terms/:id/:action', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const stores = graphStores();
  const id = parseInt(req.params.id, 10);
  const action = String(req.params.action || '').trim();
  const status = String(req.body.status || 'suggested').trim();
  if (!Number.isInteger(id)) {
    return res.redirect(appendRedirectParams(genericTermsPath({ status }), { error: 'Invalid generic term id.' }));
  }
  const nextStatus = action === 'approve'
    ? 'active'
    : action === 'reject'
      ? 'rejected'
      : action === 'disable'
        ? 'disabled'
        : null;
  if (!nextStatus) {
    return res.redirect(appendRedirectParams(genericTermsPath({ status }), { error: 'Invalid generic term action.' }));
  }
  await stores.authorityGenericTerms.setStatus(id, nextStatus, req.user.id);
  audit.log('admin.authority_generic_term_status_changed', {
    ...audit.reqContext(req),
    genericTermId: id,
    status: nextStatus
  });
  res.redirect(appendRedirectParams(genericTermsPath({ status: nextStatus === 'active' ? 'active' : status }), { saved: 1 }));
}));

router.get('/', requireAdmin, asyncHandler(async (req, res) => {
  const stores = graphStores();
  const q = String(req.query.q || '').trim();
  const typeFilter = String(req.query.type || '').trim();
  const sort = normalizeAuthoritySort(String(req.query.sort || 'name').trim());
  const direction = normalizeSortDirection(req.query.direction);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const offset = (page - 1) * PAGE_SIZE;

  const [rows, totalCount, authorityTypes, suggestionCount, jobCounts] = stores.authorities
    ? await Promise.all([
      stores.authorities.listWithStats
        ? stores.authorities.listWithStats({ limit: PAGE_SIZE, offset, query: q, authorityType: typeFilter, sort, direction })
        : stores.authorities.getAll(PAGE_SIZE, offset),
      stores.authorities.getListCount
        ? stores.authorities.getListCount({ query: q, authorityType: typeFilter })
        : stores.authorities.getCount(typeFilter || null),
      stores.authorities.getTypes ? stores.authorities.getTypes() : [],
      stores.authorityLinkSuggestions && stores.authorityLinkSuggestions.countPending
        ? stores.authorityLinkSuggestions.countPending()
        : 0,
      stores.authorityResolutionJobs && stores.authorityResolutionJobs.getCounts
        ? stores.authorityResolutionJobs.getCounts()
        : { total: 0, queued: 0, running: 0, done: 0, failed: 0 }
    ])
    : [[], 0, [], 0, { total: 0, queued: 0, running: 0, done: 0, failed: 0 }];
  const authorities = rows.map((row) => ({
    ...row,
    member_count: Number(row.member_count || 0),
    document_count: Number(row.document_count || 0)
  }));
  const currentUrl = authorityListPath({ q, type: typeFilter, sort, direction, page });

  res.render('admin/authorities', {
    pageTitle: 'Authorities',
    authorities,
    q,
    typeFilter,
    sort,
    direction,
    authorityTypes,
    currentUrl,
    authorityListPath,
    currentPage: page,
    totalPages: Math.max(1, Math.ceil(totalCount / PAGE_SIZE)),
    totalCount,
    suggestionCount,
    authorityJobCounts: jobCounts,
    bulkDeleted: parseInt(req.query.bulkDeleted, 10) || 0,
    bulkMerged: parseInt(req.query.bulkMerged, 10) || 0,
    error: req.query.error || null,
    activeKnowledgePage: 'authorities'
  });
}));

router.post('/bulk/delete', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const stores = graphStores();
  const returnTo = normalizeReturnTo(req.body.returnTo, knowledgePath('/authorities'));
  const ids = parseIdList(req.body.authority_ids);
  if (!stores.authorities || ids.length === 0) {
    return res.redirect(appendRedirectParams(returnTo, { error: 'Select at least one authority to delete.' }));
  }
  if (ids.length > 200) {
    return res.redirect(appendRedirectParams(returnTo, { error: 'Select no more than 200 authorities at once.' }));
  }

  const { deleted } = await curationActions.deleteAuthorities({ ids });

  audit.log('admin.authorities_bulk_deleted', {
    ...audit.reqContext(req),
    requested: ids.length,
    deleted,
    authorityIds: ids
  });

  return res.redirect(appendRedirectParams(returnTo, { bulkDeleted: deleted }));
}));

router.post('/bulk/merge', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const stores = graphStores();
  const returnTo = normalizeReturnTo(req.body.returnTo, knowledgePath('/authorities'));
  const ids = parseIdList(req.body.authority_ids);
  const targetAuthorityId = parseInt(req.body.target_authority_id, 10);
  if (!stores.authorities || !Number.isInteger(targetAuthorityId)) {
    return res.redirect(appendRedirectParams(returnTo, { error: 'Choose an authority to keep before merging.' }));
  }
  if (ids.length === 0) {
    return res.redirect(appendRedirectParams(returnTo, { error: 'Select at least one authority to merge.' }));
  }
  if (ids.length > 200) {
    return res.redirect(appendRedirectParams(returnTo, { error: 'Select no more than 200 authorities at once.' }));
  }

  // Validation and the transactional merge are shared with the manage
  // route (utils/knowledge-curation-actions.js; #125 Q1 A).
  const result = await curationActions.mergeAuthorities({ ids, targetAuthorityId });
  if (!result.ok) {
    return res.redirect(appendRedirectParams(returnTo, { error: result.error }));
  }
  const { mergeIds } = result;

  audit.log('admin.authorities_bulk_merged', {
    ...audit.reqContext(req),
    targetAuthorityId,
    mergedAuthorityIds: mergeIds
  });

  return res.redirect(appendRedirectParams(returnTo, { bulkMerged: mergeIds.length }));
}));

// GET /admin/knowledge/authorities/backfill — per-collection sentiment-priority list
// with entity-count preview-of-scope. Per
// docs/reviews/2026-05-31-entity-extraction-historian-lens.md A1.3 and
// docs/development-principles.md "One Canonical Backend Path per Workflow"
// (the per-row submit reuses POST /suggestion-jobs/collection/:id).
// Must be registered BEFORE router.get('/:id') to prevent the wildcard from
// intercepting /backfill.
router.get('/backfill', requireAdmin, asyncHandler(async (req, res) => {
  const collections = await db.collectionsAsync.listSentimentPriorityForBackfill();
  res.render('admin/authority-backfill', {
    pageTitle: 'Authority Backfill',
    collections,
    activeKnowledgePage: 'authority-backfill',
    queuedJobId: req.query.suggestionJobQueued || null,
    errorMessage: req.query.error || null
  });
}));

// GET /admin/knowledge/authorities/repair — dry-run preview of the authority
// repair (intent 261230 FR10.1): counts and samples of each repair, nothing
// written. Registered BEFORE router.get('/:id').
router.get('/repair', requireAdmin, asyncHandler(async (req, res) => {
  const { planRepair, describeBlockingJob } = require('../utils/authority-repair');
  const plan = await planRepair();
  const applied = req.query.applied === '1'
    ? {
      merged: parseInt(req.query.merged, 10) || 0,
      deleted: parseInt(req.query.deleted, 10) || 0,
      relabeled: parseInt(req.query.relabeled, 10) || 0,
      cleared: parseInt(req.query.cleared, 10) || 0,
      mergeErrors: parseInt(req.query.mergeErrors, 10) || 0
    }
    : null;
  // Review R-01: the apply is unavailable while a suggestion job is queued or
  // running; the preview says so and disables the button. Review R-08: the
  // notice names the job, its last heartbeat and the force-fail on the Jobs
  // page, so a stuck job does not block the repair with no way out.
  const activeJob = await db.authoritySuggestionJobsAsync.getAnyPendingOrRunning();
  res.render('admin/authority-repair', {
    pageTitle: 'Authority Repair',
    plan,
    applied,
    suggestionJobActive: !!activeJob,
    blockingJob: activeJob ? describeBlockingJob(activeJob) : null,
    errorMessage: req.query.error || null,
    activeKnowledgePage: 'authority-backfill'
  });
}));

// POST /admin/knowledge/authorities/repair — applies the repair (FR10.2-FR10.6).
// Admin-only and CSRF-checked like every POST here; corpus mutations need an
// explicit admin trigger (docs/development-principles.md). Synchronous: one
// transaction per merge group and per chunk of 200 deletes or relabels, each
// retried on transient errors, and a second apply finishes an interrupted one.
router.post('/repair', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  // Review R-01: a suggestion job reads its authority list once and then links
  // to those ids, so merging or deleting authorities underneath it could leave
  // a link to a removed authority. Refuse while any job is queued or running,
  // as the suggestion-job triggers refuse a second job (FR10.1, NFR3;
  // docs/development-principles.md "Guards must be symmetric"). Review R-07:
  // applyRepair makes that check inside its lease, which in turn stops jobs
  // being queued or claimed while it runs, and refuses while another apply
  // holds the lease.
  const {
    applyRepair, describeStoppedRepair, RepairUnavailableError, RepairStoppedError
  } = require('../utils/authority-repair');
  let result;
  try {
    result = await applyRepair({ userId: req.user ? req.user.id : null });
  } catch (err) {
    if (err instanceof RepairUnavailableError) {
      return res.redirect(appendRedirectParams(knowledgePath('/authorities/repair'), {
        error: err.message
      }));
    }
    if (!(err instanceof RepairStoppedError)) throw err;
    // Incident 2027-01-01: an apply that failed after its retries returned a
    // bare 500 although the merges before the failure had committed. It now
    // logs the error, audits what committed, and returns to the preview
    // saying it stopped partway and that applying again finishes the rest
    // (FR10.1, FR10.6; docs/background-jobs.md "The repair's retry and
    // chunking"). Review R-13: the stop's `reason` (lease_lost,
    // database_error or plan_failed) picks the message and is audited, so a
    // lost lease is not reported as a database error, and the message names
    // any groups that could not be merged.
    const partial = err.result;
    void logger.error('authority-repair', 'The authority repair stopped partway.', {
      reason: err.reason,
      error: describeError(err.cause),
      mergedAuthorities: partial.mergedAuthorities,
      deletedAuthorities: partial.deletedAuthorities,
      relabeledSuggestions: partial.relabeledSuggestions,
      clearedZeroLinks: partial.clearedZeroLinks,
      mergeErrors: partial.mergeErrors
    });
    audit.log('admin.authority_repair_applied', {
      ...audit.reqContext(req),
      completed: false,
      reason: err.reason,
      error: err.cause && err.cause.message ? err.cause.message : String(err.cause),
      mergedGroups: partial.mergeGroups,
      mergedAuthorities: partial.mergedAuthorities,
      deletedAuthorities: partial.deletedAuthorities,
      keptAuthorities: partial.keptAuthorities,
      relabeledSuggestions: partial.relabeledSuggestions,
      clearedZeroLinks: partial.clearedZeroLinks,
      mergeErrors: partial.mergeErrors
    });
    return res.redirect(appendRedirectParams(knowledgePath('/authorities/repair'), {
      error: describeStoppedRepair(partial, err.reason)
    }));
  }
  audit.log('admin.authority_repair_applied', {
    ...audit.reqContext(req),
    completed: true,
    mergedGroups: result.mergeGroups,
    mergedAuthorities: result.mergedAuthorities,
    deletedAuthorities: result.deletedAuthorities,
    keptAuthorities: result.keptAuthorities,
    relabeledSuggestions: result.relabeledSuggestions,
    clearedZeroLinks: result.clearedZeroLinks,
    mergeErrors: result.mergeErrors
  });
  return res.redirect(appendRedirectParams(knowledgePath('/authorities/repair'), {
    applied: 1,
    merged: result.mergedAuthorities,
    deleted: result.deletedAuthorities,
    relabeled: result.relabeledSuggestions,
    cleared: result.clearedZeroLinks,
    mergeErrors: result.mergeErrors.length
  }));
}));

// GET /admin/knowledge/authorities/merge — dedicated Merge Authority workflow
// page. Landed here (per docs/ui-template-standards.md § Danger zone) so the
// authority-detail danger zone can remain a single-button link matching the
// entity-detail pattern. Accepts ?source_id=<n> to pre-load the source
// authority. Target is picked on this page; POST goes to /:id/merge below.
// MUST be registered BEFORE router.get('/:id').
router.get('/merge', requireAdmin, asyncHandler(async (req, res) => {
  const stores = graphStores();
  const sourceId = parseInt(req.query.source_id, 10);
  const sourceAuthority = Number.isInteger(sourceId) && stores.authorities
    ? await stores.authorities.getById(sourceId)
    : null;
  if (!sourceAuthority) {
    return res.status(404).render('error', { message: 'Source authority not found', error: {} });
  }
  res.render('admin/merge-authority', {
    pageTitle: `Merge Authority: ${sourceAuthority.canonical_name}`,
    sourceAuthority: {
      ...sourceAuthority,
      properties: parseJsonMaybe(sourceAuthority.properties)
    },
    // No csrfToken option: res.locals.csrfToken is the only page token
    // (docs/ui-template-standards.md "CSRF"; #105).
    activeKnowledgePage: 'authorities',
    errorMessage: req.query.error || null
  });
}));

// GET /admin/knowledge/authorities/:id/chronology.json — JSON endpoint for the
// chronology infinite-scroll loader. Accepts optional query params:
//   ?since= / ?until= (YYYY-MM-DD), ?collectionId=, ?signalTypes= (comma-sep),
//   ?cursor= (base64 opaque token), ?limit= (clamped to 1–100, default 50).
// Returns { events: [...], nextCursor: <string|null> }.
// MUST be registered BEFORE router.get('/:id') so the literal '.json' suffix
// wins over the /:id wildcard.
// Per docs/reviews/2026-05-31-entity-extraction-historian-lens.md U6.3 + U6.4.
router.get('/:id/chronology.json', requireAdmin, asyncHandler(async (req, res) => {
  const authorityId = parseInt(req.params.id, 10);
  if (!Number.isInteger(authorityId)) return res.status(400).json({ error: 'Invalid authority id.' });

  const opts = {
    since: typeof req.query.since === 'string' && req.query.since.match(/^\d{4}-\d{2}-\d{2}$/) ? req.query.since : null,
    until: typeof req.query.until === 'string' && req.query.until.match(/^\d{4}-\d{2}-\d{2}$/) ? req.query.until : null,
    collectionId: (function() {
      const parsed = parseInt(req.query.collectionId, 10);
      return Number.isInteger(parsed) ? parsed : null;
    })(),
    signalTypes: typeof req.query.signalTypes === 'string'
      ? req.query.signalTypes.split(',').map((s) => s.trim()).filter(Boolean)
      : null,
    cursor: typeof req.query.cursor === 'string' ? req.query.cursor : null,
    limit: Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50))
  };

  const result = await db.authorityChronologyAsync.loadEvents(authorityId, opts);
  res.json(result);
}));

// GET /admin/knowledge/authorities/:id/chronology — server-rendered first page of
// the merged timeline (citations, relationships, sentiment, date events).
// Registered BEFORE router.get('/:id') so the literal /chronology suffix wins.
// Per docs/reviews/2026-05-31-entity-extraction-historian-lens.md U6.1–U6.4.
router.get('/:id/chronology', requireAdmin, asyncHandler(async (req, res) => {
  const stores = graphStores();
  const authorityId = parseInt(req.params.id, 10);
  if (!Number.isInteger(authorityId)) {
    return res.status(404).render('error', { message: 'Authority not found', error: {} });
  }
  const authority = stores.authorities ? await stores.authorities.getById(authorityId) : null;
  if (!authority) return res.status(404).render('error', { message: 'Authority not found', error: {} });

  const filters = {
    since: typeof req.query.since === 'string' && req.query.since.match(/^\d{4}-\d{2}-\d{2}$/) ? req.query.since : '',
    until: typeof req.query.until === 'string' && req.query.until.match(/^\d{4}-\d{2}-\d{2}$/) ? req.query.until : '',
    collectionId: (function() {
      const parsed = parseInt(req.query.collectionId, 10);
      return Number.isInteger(parsed) ? parsed : null;
    })(),
    signalTypes: typeof req.query.signalTypes === 'string'
      ? req.query.signalTypes.split(',').map((s) => s.trim()).filter(Boolean)
      : []
  };
  const SIGNAL_TYPES = ['citation', 'relationship', 'sentiment', 'date'];
  const activeSignalTypes = filters.signalTypes.length ? filters.signalTypes : SIGNAL_TYPES.slice();

  const result = await db.authorityChronologyAsync.loadEvents(authorityId, {
    since: filters.since || null,
    until: filters.until || null,
    collectionId: filters.collectionId,
    signalTypes: activeSignalTypes,
    cursor: null,
    limit: 50
  });

  // Build year buckets server-side for the initial render.
  const buckets = [];
  let currentYear = null;
  result.events.forEach((e) => {
    const year = String(e.sortDate || '').slice(0, 4) || 'Undated';
    if (year !== currentYear) {
      buckets.push({ year, events: [] });
      currentYear = year;
    }
    buckets[buckets.length - 1].events.push(e);
  });

  const collections = await db.collectionsAsync.getAll().catch(() => []);

  res.render('admin/authority-detail-chronology', {
    pageTitle: authority.canonical_name + ' — Chronology',
    activeKnowledgePage: 'authorities',
    authority,
    filters,
    activeSignalTypes,
    signalTypes: SIGNAL_TYPES,
    collections,
    buckets,
    nextCursor: result.nextCursor
  });
}));

router.get('/:id', requireAdmin, asyncHandler(async (req, res) => {
  const stores = graphStores();
  const authorityId = parseInt(req.params.id, 10);
  if (!Number.isInteger(authorityId) || !stores.authorities) {
    return res.status(404).render('error', { message: 'Authority not found', error: {} });
  }

  const authority = await stores.authorities.getById(authorityId);
  if (!authority) {
    return res.status(404).render('error', { message: 'Authority not found', error: {} });
  }

  const detailState = await buildAuthorityDetailViewModel(authorityId);

  res.render('admin/authority-detail', {
    pageTitle: authority.canonical_name,
    authority: {
      ...authority,
      properties: parseJsonMaybe(authority.properties)
    },
    members: detailState.members,
    linkedEntities: detailState.members,
    aliases: detailState.aliases,
    citations: detailState.citations,
    relationships: detailState.relationships,
    sentimentSummary: detailState.sentimentSummary || [],
    sentimentList: detailState.sentimentList || [],
    authorityWorkspace: detailState.workspace,
    activeKnowledgePage: 'authorities',
    flashes: flashesFromQuery(req.query, ['authorityMerged', 'unlinked', 'reassigned'])
  });
}));

router.post('/:id/members/:entityId/unlink', express.urlencoded({ extended: false }), requireCurate('entity', 'entityId'), asyncHandler(async (req, res) => {
  const stores = graphStores();
  const authorityId = parseInt(req.params.id, 10);
  const entityId = parseInt(req.params.entityId, 10);
  if (!Number.isInteger(authorityId) || !Number.isInteger(entityId) || !stores.entities) {
    return res.redirect(knowledgePath(`/authorities/${authorityId}?error=` + encodeURIComponent('Invalid authority member.')));
  }

  try {
    const entity = await stores.entities.getById(entityId);
    if (!entity || Number(entity.authority_id) !== authorityId) {
      throw new Error('Entity is not linked to this authority.');
    }
    await stores.entities.assignAuthority(entityId, null);
    audit.log('admin.authority_member_unlinked', {
      ...audit.reqContext(req),
      authorityId,
      entityId
    });
    return res.redirect(knowledgePath(`/authorities/${authorityId}?unlinked=1`));
  } catch (err) {
    return res.redirect(knowledgePath(`/authorities/${authorityId}?error=` + encodeURIComponent(err.message)));
  }
}));

router.post('/:id/members/:entityId/reassign', express.urlencoded({ extended: false }), requireCurate('entity', 'entityId'), asyncHandler(async (req, res) => {
  const stores = graphStores();
  const authorityId = parseInt(req.params.id, 10);
  const entityId = parseInt(req.params.entityId, 10);
  const targetAuthorityId = parseInt(req.body.authority_id, 10);
  if (!Number.isInteger(authorityId) || !Number.isInteger(entityId) || !Number.isInteger(targetAuthorityId) || !stores.entities || !stores.authorities) {
    return res.redirect(knowledgePath(`/authorities/${authorityId}?error=` + encodeURIComponent('Choose a valid target authority.')));
  }

  try {
    const [entity, currentAuthority, targetAuthority] = await Promise.all([
      stores.entities.getById(entityId),
      stores.authorities.getById(authorityId),
      stores.authorities.getById(targetAuthorityId)
    ]);
    if (!entity || Number(entity.authority_id) !== authorityId) {
      throw new Error('Entity is not linked to this authority.');
    }
    if (!currentAuthority || !targetAuthority) {
      throw new Error('Authority not found.');
    }
    if (targetAuthorityId === authorityId) {
      throw new Error('Choose a different authority to move this entity to.');
    }
    if (entity.entity_type !== targetAuthority.authority_type || currentAuthority.authority_type !== targetAuthority.authority_type) {
      throw new Error('Entity type must match the target authority type.');
    }
    await stores.entities.assignAuthority(entityId, targetAuthorityId);
    audit.log('admin.authority_member_reassigned', {
      ...audit.reqContext(req),
      authorityId,
      targetAuthorityId,
      entityId
    });
    return res.redirect(knowledgePath(`/authorities/${authorityId}?reassigned=1`));
  } catch (err) {
    return res.redirect(knowledgePath(`/authorities/${authorityId}?error=` + encodeURIComponent(err.message)));
  }
}));

router.post('/:id/merge', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const stores = graphStores();
  const authorityId = parseInt(req.params.id, 10);
  const targetAuthorityId = parseInt(req.body.target_authority_id, 10);
  if (!Number.isInteger(authorityId) || !Number.isInteger(targetAuthorityId) || authorityId === targetAuthorityId) {
    return res.redirect(knowledgePath(`/authorities/${authorityId}?error=` + encodeURIComponent('Choose a different authority to merge into.')));
  }

  try {
    await db.withTransactionAsync(async () => {
      await stores.authorities.mergeAuthorities(targetAuthorityId, authorityId);
    });
    return res.redirect(knowledgePath(`/authorities/${targetAuthorityId}?authorityMerged=1`));
  } catch (err) {
    return res.redirect(knowledgePath(`/authorities/${authorityId}?error=` + encodeURIComponent(err.message)));
  }
}));

// POST /admin/knowledge/authorities/suggestion-jobs — full-corpus authority suggestion run.
// Refuses while a full-corpus job is queued or running, the same guard as the
// collection route below (intent 261230 FR5.2; docs/development-principles.md
// "Guards must be symmetric"). hasPendingOrRunningForCollection(null) matches
// `collection_id IS NULL`, the full-corpus scope.
router.post('/suggestion-jobs', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const alreadyQueued = await db.authoritySuggestionJobsAsync.hasPendingOrRunningForCollection(null);
  if (alreadyQueued) {
    return res.redirect(knowledgePath('/?error=' + encodeURIComponent('A full-corpus authority suggestion job is already running or queued.')));
  }
  let jobId;
  try {
    jobId = await db.authoritySuggestionJobsAsync.create({
      collection_id: null,
      requested_by_user_id: req.user ? req.user.id : null
    });
  } catch (err) {
    // Review R-07: create() refuses while an authority repair holds its lease.
    if (err.code !== db.authoritySuggestionJobsAsync.REPAIR_IN_PROGRESS_CODE) throw err;
    return res.redirect(knowledgePath('/?error=' + encodeURIComponent(err.message)));
  }
  return res.redirect(knowledgePath(`/?suggestionJobQueued=${jobId}`));
}));

// POST /admin/knowledge/authorities/suggestion-jobs/collection/:id — collection-scoped run
router.post('/suggestion-jobs/collection/:id', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const collectionId = parseInt(req.params.id, 10);
  if (!Number.isInteger(collectionId)) {
    return res.redirect(knowledgePath('/authorities?error=' + encodeURIComponent('Invalid collection id.')));
  }
  const alreadyQueued = await db.authoritySuggestionJobsAsync.hasPendingOrRunningForCollection(collectionId);
  if (alreadyQueued) {
    return res.redirect(knowledgePath('/authorities/backfill?error=' + encodeURIComponent('An authority suggestion job for this collection is already running or queued.')));
  }
  let jobId;
  try {
    jobId = await db.authoritySuggestionJobsAsync.create({
      collection_id: collectionId,
      requested_by_user_id: req.user ? req.user.id : null
    });
  } catch (err) {
    // Review R-07: create() refuses while an authority repair holds its lease.
    if (err.code !== db.authoritySuggestionJobsAsync.REPAIR_IN_PROGRESS_CODE) throw err;
    return res.redirect(knowledgePath('/authorities/backfill?error=' + encodeURIComponent(err.message)));
  }
  return res.redirect(knowledgePath(`/authorities/backfill?suggestionJobQueued=${jobId}`));
}));

// POST /admin/knowledge/authorities/suggestions/disambiguation/:entityId/approve
// Transactionally approves the chosen authority for a grouped disambiguation
// decision: cascade-rejects sibling pending suggestions and links the entity.
// Per docs/reviews/2026-05-31-entity-extraction-historian-lens.md U3.1, U3.3.
router.post('/suggestions/disambiguation/:entityId/approve', express.json(), requireCurate('entity', 'entityId'), asyncHandler(async (req, res) => {
  const entityId = parseInt(req.params.entityId, 10);
  const authorityId = parseInt(req.body.authorityId, 10);
  if (!Number.isInteger(entityId) || !Number.isInteger(authorityId)) {
    return res.status(400).json({ error: 'Invalid ids' });
  }

  const runDisambiguationApprove = async () => {
    // Reject all sibling pending suggestions for this entity.
    await db.runAsync(`
      UPDATE authority_link_suggestions
      SET status = 'rejected',
          reviewed_at = CURRENT_TIMESTAMP,
          reviewed_by_user_id = ?
      WHERE entity_id = ? AND status = 'pending' AND suggested_authority_id != ?
    `, [req.user?.id || null, entityId, authorityId]);
    // Approve the chosen suggestion.
    await db.runAsync(`
      UPDATE authority_link_suggestions
      SET status = 'approved',
          reviewed_at = CURRENT_TIMESTAMP,
          reviewed_by_user_id = ?
      WHERE entity_id = ? AND status = 'pending' AND suggested_authority_id = ?
    `, [req.user?.id || null, entityId, authorityId]);
    // Link the entity to the chosen authority.
    await db.runAsync('UPDATE entities SET authority_id = ? WHERE id = ?', [authorityId, entityId]);
  };

  await db.withTransactionAsync(runDisambiguationApprove);

  if (typeof db.saveDatabase === 'function') await db.saveDatabase();
  audit.log('admin.disambiguation_approve', { ...audit.reqContext(req), entityId, authorityId });
  res.json({ success: true });
}));

// POST /admin/knowledge/authorities/suggestions/disambiguation/:entityId/new-authority
// Rejects all pending suggestions for the entity and creates a fresh authority
// record matching the entity's type + canonical_name, then links the entity.
// Per docs/reviews/2026-05-31-entity-extraction-historian-lens.md U3.1, U3.3.
router.post('/suggestions/disambiguation/:entityId/new-authority', express.json(), requireCurate('entity', 'entityId'), asyncHandler(async (req, res) => {
  const entityId = parseInt(req.params.entityId, 10);
  if (!Number.isInteger(entityId)) return res.status(400).json({ error: 'Invalid entityId' });

  const stores = graphStores();
  const entity = stores.entities ? await stores.entities.getById(entityId) : null;
  if (!entity) return res.status(404).json({ error: 'Entity not found' });

  let newAuthorityId = null;

  const runNewAuthority = async () => {
    await db.runAsync(`
      UPDATE authority_link_suggestions
      SET status = 'rejected',
          reviewed_at = CURRENT_TIMESTAMP,
          reviewed_by_user_id = ?
      WHERE entity_id = ? AND status = 'pending'
    `, [req.user?.id || null, entityId]);
    newAuthorityId = await stores.authorities.create({
      authority_type: entity.entity_type,
      canonical_name: entity.canonical_name,
      description: null,
      properties: {},
      external_source: null,
      external_key: null
    });
    await db.runAsync('UPDATE entities SET authority_id = ? WHERE id = ?', [newAuthorityId, entityId]);
  };

  await db.withTransactionAsync(runNewAuthority);

  if (typeof db.saveDatabase === 'function') await db.saveDatabase();
  audit.log('admin.disambiguation_new_authority', { ...audit.reqContext(req), entityId, newAuthorityId });
  res.json({ success: true, authorityId: newAuthorityId });
}));

module.exports = router;
