'use strict';

const express = require('express');
const router = express.Router();
const { requireAdmin } = require('../middleware/auth');
const { asyncHandler } = require('../utils/async-handler');
const audit = require('../utils/audit-log');
const db = require('../database/db');
const { suggestEntityType } = require('../utils/sentiment-phrase-typing');
const curationActions = require('../utils/knowledge-curation-actions');

// PR 4 — collection-scoped knowledge workbench, security-critical surface.
// Per docs/superpowers/specs/2026-06-26-collection-scoped-knowledge-workbench-design.md
// § "Phrase-target promotion blast radius (highest-priority hazard)", the
// admin promote handlers update every matching annotation across the
// corpus. When a collection-manager promotes a phrase, the UPDATE must
// be SCOPED — annotations of the same normalized phrase in other
// collections must remain untouched. We achieve scoping by restricting
// the candidate annotation set up front (the shared promote action then
// updates only the annotations in that set, naturally honoring the
// scope) and by attaching req.curatorAllowedCollectionIds to the
// annotation fetch via the scopeCollectionIds parameter.
//
// The promote bodies (annotation lookup, entity create/update, retarget and
// citation create) live in utils/knowledge-curation-actions.js, shared with
// the collection-scoped manage routes (#125, Q1 A); the responses and audit
// events here are unchanged (FR9).
//
// Suppression endpoints stay admin-only. Per the table schema (see
// database/migrations.js v50 sentiment_phrase_suppressions), suppression
// is keyed on the normalized phrase with UNIQUE target_phrase_normalized
// — it is a global decision by design. Allowing a single-collection
// manager to add a global suppression would let one curator hide a
// phrase target from every other collection. A future per-collection
// suppression schema (not in scope here) is the right path; for now,
// suppression stays admin-only.

function path(suffix = '') {
  return '/admin/knowledge/sentiment/phrase-targets' + suffix;
}

function parsePromotionScope(body) {
  const collectionId = body.collectionId ? parseInt(body.collectionId, 10) : null;
  const polarity = ['positive', 'negative', 'neutral', 'mixed'].includes(String(body.polarity || ''))
    ? String(body.polarity)
    : '';
  return {
    collectionId: Number.isInteger(collectionId) ? collectionId : null,
    polarity
  };
}

function parseListContext(source = {}, defaults = {}) {
  const tab = source.tab === 'suppressed' ? 'suppressed' : (defaults.tab || 'active');
  const page = Math.max(1, parseInt(source.page, 10) || defaults.page || 1);
  const minFrequency = Math.max(1, parseInt(source.minFrequency, 10) || defaults.minFrequency || 1);
  const collectionId = source.collectionId ? parseInt(source.collectionId, 10) : null;
  const polarity = ['positive', 'negative', 'neutral', 'mixed'].includes(String(source.polarity || ''))
    ? String(source.polarity)
    : '';
  return {
    tab,
    q: String(source.q || defaults.q || '').trim(),
    collectionId: Number.isInteger(collectionId) ? collectionId : null,
    polarity,
    minFrequency,
    page
  };
}

function listPath(context = {}, extra = {}) {
  const params = new URLSearchParams();
  const ctx = parseListContext({ ...context, ...extra }, context);
  params.set('tab', ctx.tab);
  if (ctx.q) params.set('q', ctx.q);
  if (ctx.collectionId) params.set('collectionId', String(ctx.collectionId));
  if (ctx.polarity) params.set('polarity', ctx.polarity);
  if (ctx.minFrequency && ctx.minFrequency !== 1) params.set('minFrequency', String(ctx.minFrequency));
  if (ctx.page && ctx.page > 1) params.set('page', String(ctx.page));
  Object.entries(extra).forEach(([key, value]) => {
    if (value != null && value !== '' && key !== 'tab') params.set(key, String(value));
  });
  return path('?' + params.toString());
}

router.get('/', requireAdmin, asyncHandler(async (req, res) => {
  const tab = req.query.tab === 'suppressed' ? 'suppressed' : 'active';
  const minFrequency = Math.max(1, parseInt(req.query.minFrequency, 10) || 1);
  const q = String(req.query.q || '').trim();
  const collectionId = req.query.collectionId ? parseInt(req.query.collectionId, 10) : null;
  const polarity = ['positive', 'negative', 'neutral', 'mixed'].includes(String(req.query.polarity || ''))
    ? String(req.query.polarity)
    : '';
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = 50;

  let aggregated = [];
  let suppressed = [];
  let totalCount = 0;
  let activeCount = 0;
  let suppressedCount = 0;
  if (tab === 'active') {
    const filterOpts = {
      limit: pageSize,
      offset: (page - 1) * pageSize,
      includeSuppressed: false,
      minFrequency,
      q,
      collectionId: Number.isInteger(collectionId) ? collectionId : null,
      polarity
    };
    aggregated = await db.sentimentAsync.aggregatePhraseTargets({
      ...filterOpts
    });
    totalCount = await db.sentimentAsync.countPhraseTargets(filterOpts);
    activeCount = totalCount;
    aggregated = aggregated.map((row) => ({ ...row, suggestedType: suggestEntityType(row.phraseDisplay) }));
  } else {
    suppressed = await db.sentimentPhraseSuppressionsAsync.list();
    totalCount = suppressed.length;
    suppressedCount = suppressed.length;
    activeCount = await db.sentimentAsync.countPhraseTargets({
      limit: 1,
      offset: 0,
      includeSuppressed: false,
      minFrequency: 1,
      q: '',
      collectionId: null,
      polarity: ''
    });
  }
  if (tab === 'active') {
    suppressedCount = (await db.sentimentPhraseSuppressionsAsync.list()).length;
  }
  const collections = db.collectionsAsync && db.collectionsAsync.getAll
    ? await db.collectionsAsync.getAll()
    : [];

  res.render('admin/sentiment-phrase-targets', {
    pageTitle: 'Phrase Targets',
    activeKnowledgePage: 'sentiment-phrase-targets',
    tab,
    aggregated,
    suppressed,
    minFrequency,
    q,
    collectionId: Number.isInteger(collectionId) ? collectionId : null,
    polarity,
    collections,
    page,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
    totalCount,
    activeCount,
    suppressedCount,
    error: req.query.error || null,
    saved: req.query.saved || null
  });
}));

// Suppression endpoints stay admin-only per the schema-level rationale
// in the header comment: sentiment_phrase_suppressions is global by
// design (UNIQUE on target_phrase_normalized). Promoting suppression to
// per-collection scope requires a schema change beyond this PR's scope.
router.post('/suppressions', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const context = parseListContext(req.body);
  const errBack = (msg) => listPath(context, { tab: 'active', error: msg });
  const phrase = String(req.body.phrase || '').trim();
  if (!phrase) return res.redirect(errBack('Phrase is required.'));
  const notes = String(req.body.notes || '').trim() || null;
  try {
    const id = await db.sentimentPhraseSuppressionsAsync.add({ phrase, notes, userId: req.user?.id || null });
    audit.log('admin.sentiment_phrase_suppressed', { ...audit.reqContext(req), suppressionId: id, phrase });
    res.redirect(listPath(context, { tab: 'active', saved: 1 }));
  } catch (err) {
    res.redirect(errBack(err.message || 'Already suppressed.'));
  }
}));

router.post('/suppressions/:id/delete', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const context = parseListContext(req.body, { tab: 'suppressed' });
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.redirect(listPath(context, { tab: 'suppressed', error: 'Invalid id.' }));
  await db.sentimentPhraseSuppressionsAsync.delete(id);
  audit.log('admin.sentiment_phrase_suppression_removed', { ...audit.reqContext(req), suppressionId: id });
  res.redirect(listPath(context, { tab: 'suppressed', saved: 1 }));
}));

// requireCuratePhrase — phrase-target gate. The middleware factory's
// generic phraseTarget kind reads `req.body.normalizedPhrase`, but this
// route's form posts `phrase` (display) and `phrase_normalized` (normalized
// form, computed client-side). We translate before delegating to the
// generic predicate so the gate and the handler agree on the input.
function requireCuratePhrase(req, res, next) {
  return asyncHandler(async (req2, res2, next2) => {
    if (!req2.isAuthenticated || !req2.isAuthenticated()) {
      return res2.status(401).json({ error: 'Authentication required.' });
    }
    if (req2.user.role === 'admin') return next2();

    const rawPhrase = String(
      req2.body.phrase_normalized || req2.body.phrase || ''
    ).trim();
    if (!rawPhrase) return res2.status(404).end();
    const normalized = db.normalizeSentimentPhrase
      ? db.normalizeSentimentPhrase(rawPhrase)
      : rawPhrase.toLowerCase();

    req2.curatorPermissionCache = req2.curatorPermissionCache || new Map();
    const result = await db.curatorAccessAsync.userCanCuratePhraseTarget(
      req2.user,
      normalized,
      { cache: req2.curatorPermissionCache }
    );
    if (!result.allowed) return res2.status(404).end();
    req2.curatorAllowedCollectionIds = result.collectionIds;
    return next2();
  })(req, res, next);
}

router.post('/promote', express.urlencoded({ extended: false }), requireCuratePhrase, asyncHandler(async (req, res) => {
  const context = parseListContext(req.body);
  const errBack = (msg) => listPath(context, { tab: 'active', error: msg });
  const phrase = String(req.body.phrase || '').trim();
  const entityType = String(req.body.entity_type || '').trim();
  const canonicalName = String(req.body.canonical_name || '').trim();

  const scope = parsePromotionScope(req.body);
  scope.phraseNormalized = String(req.body.phrase_normalized || '').trim();
  // SECURITY-CRITICAL — see file-header comment and spec § "Phrase-target
  // promotion blast radius". When the request comes from a non-admin
  // collection-manager, the predicate middleware attaches
  // req.curatorAllowedCollectionIds. We narrow the candidate annotation
  // set to documents in those collections so the per-annotation UPDATE
  // loop cannot touch other curators' rows. Admins do not pass
  // scopeCollectionIds — the admin path is corpus-wide.
  if (req.user.role !== 'admin' && Array.isArray(req.curatorAllowedCollectionIds)) {
    scope.scopeCollectionIds = req.curatorAllowedCollectionIds;
  }

  const result = await curationActions.promotePhrase({
    phrase,
    entityType,
    canonicalName,
    scope,
    userId: req.user?.id || null
  });
  if (!result.ok) return res.redirect(errBack(result.error));

  audit.log('admin.sentiment_phrase_promoted', {
    ...audit.reqContext(req),
    phrase,
    entityId: result.entityId,
    scope,
    annotationsRetargeted: result.annotationsRetargeted,
    citationIds: result.citationIds
  });
  res.redirect(listPath(context, { tab: 'active', saved: 1 }));
}));

router.post('/promote-existing', express.urlencoded({ extended: false }), requireCuratePhrase, asyncHandler(async (req, res) => {
  const context = parseListContext(req.body);
  const errBack = (msg) => listPath(context, { tab: 'active', error: msg });
  const phrase = String(req.body.phrase || '').trim();
  const entityId = parseInt(req.body.entity_id, 10);

  const scope = parsePromotionScope(req.body);
  scope.phraseNormalized = String(req.body.phrase_normalized || '').trim();
  // SECURITY-CRITICAL — same scope narrowing as /promote above. See
  // spec § "Phrase-target promotion blast radius" and the file-header
  // comment. Admins remain corpus-wide; managers are clipped to their
  // authorized collections.
  if (req.user.role !== 'admin' && Array.isArray(req.curatorAllowedCollectionIds)) {
    scope.scopeCollectionIds = req.curatorAllowedCollectionIds;
  }

  const result = await curationActions.promotePhraseExisting({
    phrase,
    entityId,
    scope,
    userId: req.user?.id || null
  });
  if (!result.ok) return res.redirect(errBack(result.error));

  audit.log('admin.sentiment_phrase_promoted_existing', {
    ...audit.reqContext(req),
    phrase,
    entityId,
    scope,
    annotationsRetargeted: result.annotationsRetargeted,
    citationIds: result.citationIds
  });
  res.redirect(listPath(context, { tab: 'active', saved: 1 }));
}));

module.exports = router;
