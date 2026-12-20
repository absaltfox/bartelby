'use strict';

// Shared knowledge curation actions (#125, requirements Q1 A).
//
// The bodies of the admin review, authority-suggestion, phrase-target and
// authority bulk handlers live here so the admin routes
// (routes/admin-review.js, routes/admin-authorities.js,
// routes/admin-sentiment-phrase-targets.js) and the collection-scoped manage
// routes (routes/manage-knowledge-actions.js) run one implementation. Each
// function returns a result object; the route keeps its own response shape,
// status codes and audit event, so the admin responses do not change (FR9).
//
// Scoping is the caller's job: the manage routes check item-in-collection
// with middleware/collection-scope.js before calling, pass
// `scopeCollectionIds` to the phrase promotions, and pass an
// `assertInScope` callback to the authority merge/delete, which runs it for
// every selected authority inside the write's transaction
// (docs/knowledge-graph-design.md "Relaxed-auth pattern for in-scope
// POSTs"; docs/development-principles.md "Guards must be symmetric").

const { CITATION_APPROVAL_STATUSES, EXTRACTION_METHODS } = require('./knowledge-approval');
const { normalizeComparable } = require('./entity-resolution');

// Lazily required so this module can be loaded without opening the
// database (the same reason the routes require heavy modules lazily).
function getDb() {
  return require('../database/db');
}

// Thrown by an `assertInScope` callback to refuse a whole authority
// merge/delete. The transaction rolls back before any write lands.
class NotInCollectionError extends Error {
  constructor(message = 'Not found.') {
    super(message);
    this.name = 'NotInCollectionError';
    this.code = 'not_in_collection';
  }
}

// ── Citations (review queue) ────────────────────────────────────────────────

async function confirmCitation({ id, userId }) {
  await getDb().citationsAsync.approve(id, userId, 'manual');
  return { ok: true, action: 'approved' };
}

async function rejectCitation({ id, userId }) {
  await getDb().citationsAsync.reject(id, userId);
  return { ok: true, action: 'rejected' };
}

// Approved citations cannot be deleted from the review queue. Deletion goes
// through graphMaintenance.resetCitationsById, the same orphan cleanup the
// rerun reset uses (review finding R12).
async function deleteCitation({ id }) {
  const db = getDb();
  const row = await db.getAsync('SELECT approval_status FROM citations WHERE id = ?', [id]);
  if (row && row.approval_status === CITATION_APPROVAL_STATUSES.APPROVED) {
    return { ok: false, status: 400, error: 'Cannot delete an approved citation.' };
  }
  if (row) {
    await db.graphMaintenance.resetCitationsById([id]);
  }
  return { ok: true, action: 'deleted', deleted: !!row };
}

// action: 'approve' | 'reject' | 'delete'. Individual approve/reject
// failures are skipped, as the admin bulk handlers always did; delete skips
// approved citations. Returns { count }.
async function bulkCitations(action, ids, { userId } = {}) {
  const db = getDb();
  let count = 0;
  if (action === 'approve' || action === 'reject') {
    for (const id of ids) {
      try {
        if (action === 'approve') {
          await db.citationsAsync.approve(id, userId, 'manual');
        } else {
          await db.citationsAsync.reject(id, userId);
        }
        count++;
      } catch (e) { /* skip individual failures */ }
    }
    return { count };
  }
  if (action === 'delete') {
    const deletable = [];
    for (const id of ids) {
      const row = await db.getAsync('SELECT approval_status FROM citations WHERE id = ?', [id]);
      if (row && row.approval_status !== CITATION_APPROVAL_STATUSES.APPROVED) deletable.push(id);
    }
    if (deletable.length > 0) {
      const summary = await db.graphMaintenance.resetCitationsById(deletable);
      count = summary.deletedCitations;
    }
    return { count };
  }
  throw new Error(`bulkCitations: unknown action "${action}"`);
}

// ── Authority-link suggestions ──────────────────────────────────────────────

// Returns { ok, status, error } for 404 / 409, or
// { ok: true, suggestion, removedSiblingIds }.
async function approveSuggestion({ id, userId }) {
  const db = getDb();
  const store = db.authorityLinkSuggestionsAsync;
  const suggestion = await store.getById(id);
  if (!suggestion) return { ok: false, status: 404, error: 'Authority suggestion not found.' };
  if (suggestion.status !== 'pending') return { ok: false, status: 409, error: 'Suggestion already reviewed.' };

  const siblings = await store.list('pending', 100, { entityId: suggestion.entity_id });
  const removedSiblingIds = siblings.filter((s) => s.id !== id).map((s) => s.id);
  await db.withTransactionAsync(async () => {
    await store.approve(id, userId);
  });
  return { ok: true, suggestion, removedSiblingIds };
}

async function rejectSuggestion({ id, userId }) {
  const store = getDb().authorityLinkSuggestionsAsync;
  const suggestion = await store.getById(id);
  if (!suggestion) return { ok: false, status: 404, error: 'Authority suggestion not found.' };
  if (suggestion.status !== 'pending') return { ok: false, status: 409, error: 'Suggestion already reviewed.' };
  await store.reject(id, userId);
  return { ok: true, suggestion };
}

// action: 'approve' | 'reject'. Keeps the admin per-id `results` shape: a
// missing id is `not_found`, an already reviewed one `already_reviewed`
// (the single handler's 409, carried per item), the rest are processed.
async function bulkSuggestions(action, ids, { userId } = {}) {
  if (action !== 'approve' && action !== 'reject') {
    throw new Error(`bulkSuggestions: unknown action "${action}"`);
  }
  const db = getDb();
  const store = db.authorityLinkSuggestionsAsync;
  const results = [];
  const removedIds = new Set();

  for (const id of ids) {
    try {
      const s = await store.getById(id);
      if (!s) {
        results.push({ id, success: false, error: 'not_found' });
        continue;
      }
      if (s.status !== 'pending') {
        results.push({ id, success: false, error: 'already_reviewed' });
        removedIds.add(id);
        continue;
      }
      if (action === 'approve') {
        const siblings = await store.list('pending', 100, { entityId: s.entity_id });
        const removedSiblingIds = siblings.filter((x) => x.id !== id).map((x) => x.id);
        await db.withTransactionAsync(async () => {
          await store.approve(id, userId);
        });
        results.push({ id, success: true, removedSiblingIds });
        removedIds.add(id);
        removedSiblingIds.forEach((sid) => removedIds.add(sid));
      } else {
        await store.reject(id, userId);
        results.push({ id, success: true });
        removedIds.add(id);
      }
    } catch (err) {
      results.push({ id, success: false, error: err.message });
    }
  }

  return {
    results,
    removedIds: Array.from(removedIds),
    succeeded: results.filter((r) => r.success).length
  };
}

// Display decoration for suggestion cards, shared by the admin and manage
// queues and their context endpoints (moved from routes/admin-authorities.js).
function compactText(value, maxLength = 220) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= maxLength) return text;
  return text.slice(0, Math.max(0, maxLength - 3)).trimEnd() + '...';
}

function pluralizeCount(count, singular, plural) {
  const n = Number(count || 0);
  return `${n} ${n === 1 ? singular : (plural || singular + 's')}`;
}

function formatConfidenceLabel(confidence) {
  if (confidence == null || Number.isNaN(Number(confidence))) return null;
  return `Confidence ${Math.round(Number(confidence) * 100)}%`;
}

function formatMatchMethodLabel(method) {
  const label = String(method || '').replace(/_/g, ' ').trim();
  return label ? `Method: ${label}` : null;
}

function decorateSuggestionDisplay(suggestion) {
  if (!suggestion) return suggestion;

  const entityName = normalizeComparable(suggestion.entity_name);
  const authorityName = normalizeComparable(suggestion.suggested_authority_name);
  const exactNameMatch = suggestion.exact_name_match != null
    ? !!Number(suggestion.exact_name_match)
    : (!!entityName && entityName === authorityName);
  const memberCount = Number(suggestion.suggested_authority_member_count || 0);
  const documentCount = Number(suggestion.suggested_authority_document_count || 0);
  const contextPending = suggestion.source_document_title === undefined
    && suggestion.source_evidence_text === undefined
    && suggestion.suggested_authority_member_count === undefined
    && suggestion.suggested_authority_document_count === undefined;
  const currentAuthorityId = Number(suggestion.current_authority_id);
  const suggestedAuthorityId = Number(suggestion.suggested_authority_id);
  let currentAuthorityLabel = null;
  if (Number.isInteger(currentAuthorityId) && currentAuthorityId > 0) {
    currentAuthorityLabel = currentAuthorityId === suggestedAuthorityId
      ? 'Already linked to this authority'
      : `Currently linked to ${suggestion.current_authority_name || 'another authority'}`;
  }

  return {
    ...suggestion,
    exact_name_match: exactNameMatch,
    source_context_pending: contextPending,
    confidence_label: formatConfidenceLabel(suggestion.confidence),
    match_method_label: formatMatchMethodLabel(suggestion.match_method),
    source_document_label: contextPending ? 'Loading context...' : (suggestion.source_document_title || 'Document context unavailable'),
    source_evidence_excerpt: compactText(suggestion.source_evidence_text, 220),
    suggested_authority_member_count: memberCount,
    suggested_authority_document_count: documentCount,
    suggested_authority_stats_label: contextPending ? 'Loading authority stats...' : [
      pluralizeCount(memberCount, 'member'),
      pluralizeCount(documentCount, 'document')
    ].join(', '),
    current_authority_label: currentAuthorityLabel
  };
}

function decorateSuggestionsDisplay(suggestions) {
  return (suggestions || []).map(decorateSuggestionDisplay);
}

// ── Sentiment phrase targets ────────────────────────────────────────────────

// Phrase targets can promote to any entity type except 'date' (see
// routes/admin-sentiment-phrase-targets.js).
const PHRASE_ENTITY_TYPES = ['person', 'place', 'event', 'organization', 'topic', 'artifact', 'claim', 'role'];

// Annotations matching the normalized phrase. `scope`:
//   - collectionId: form-supplied single-collection narrowing;
//   - scopeCollectionIds: SECURITY-critical narrowing for non-admin callers
//     (the curator predicate's collections, or the manage route's one
//     collection); admins do not pass it, so the admin path stays
//     corpus-wide;
//   - polarity: optional polarity narrowing.
// The match key is the shared SQL normalizer (D6, 2026-07-04 review).
async function getScopedPhraseAnnotations(phrase, scope = {}) {
  const db = getDb();
  const normalized = scope.phraseNormalized || (db.normalizeSentimentPhrase
    ? db.normalizeSentimentPhrase(phrase)
    : String(phrase || '').trim().toLowerCase().replace(/\s+/g, ' '));
  const filters = [];
  const params = [normalized];
  if (scope.collectionId) {
    filters.push('AND document_id IN (SELECT document_id FROM document_collections WHERE collection_id = ?)');
    params.push(Number(scope.collectionId));
  }
  if (Array.isArray(scope.scopeCollectionIds) && scope.scopeCollectionIds.length) {
    const placeholders = scope.scopeCollectionIds.map(() => '?').join(',');
    filters.push(`AND document_id IN (SELECT document_id FROM document_collections WHERE collection_id IN (${placeholders}))`);
    params.push(...scope.scopeCollectionIds);
  }
  if (scope.polarity) {
    filters.push('AND polarity = ?');
    params.push(scope.polarity);
  }
  return await db.allAsync(`
    SELECT id, transcript_id, document_id, span_start, span_end, evidence_excerpt,
           target_phrase, emotion_phrase_verbatim
    FROM sentiment_annotations
    WHERE target_kind = 'phrase'
      AND ${db.normalizeSentimentPhraseSql('target_phrase')} = ?
      ${filters.join('\n')}
  `, params);
}

// D4 (2026-07-04 review): a promotion citation's passage_text must be a
// literal transcript substring at the claimed span — the annotation's
// emotion_phrase_verbatim — never the LLM's paraphrased target phrase.
function citationEvidenceFor(ann) {
  return ann.emotion_phrase_verbatim || ann.evidence_excerpt || '';
}

async function retargetAnnotations(entityId, annotations, userId) {
  const db = getDb();
  const citationIds = [];
  for (const ann of annotations) {
    await db.runAsync(`
      UPDATE sentiment_annotations
      SET target_kind = 'entity',
          target_entity_id = ?
      WHERE id = ?
    `, [entityId, ann.id]);
    const cid = await db.citationsAsync.create({
      entity_id: entityId,
      relationship_id: null,
      date_expression_id: null,
      transcript_id: ann.transcript_id,
      document_id: ann.document_id,
      passage_start: ann.span_start != null ? ann.span_start : null,
      passage_end: ann.span_end != null ? ann.span_end : null,
      passage_text: citationEvidenceFor(ann),
      extraction_method: EXTRACTION_METHODS.MANUAL,
      extraction_model: null,
      confidence: 1.0,
      approval_status: CITATION_APPROVAL_STATUSES.APPROVED,
      approval_method: 'manual',
      approved_by_user_id: userId || null
    });
    citationIds.push(cid);
  }
  return citationIds;
}

// Creates an entity and retargets the scoped annotations to it. Returns
// { ok: false, error } for a validation or write failure (the route
// redirects with it), else { ok: true, entityId, citationIds,
// annotationsRetargeted }.
async function promotePhrase({ phrase, entityType, canonicalName, scope = {}, userId }) {
  const db = getDb();
  if (!phrase) return { ok: false, error: 'Phrase is required.' };
  if (!PHRASE_ENTITY_TYPES.includes(entityType)) return { ok: false, error: 'Invalid entity type.' };
  if (!canonicalName) return { ok: false, error: 'Canonical name is required.' };

  const annotations = await getScopedPhraseAnnotations(phrase, scope);
  if (!annotations.length) return { ok: false, error: 'No matching phrase annotations to re-target.' };

  let entityId = null;
  let citationIds = [];
  try {
    await db.withTransactionAsync(async () => {
      entityId = await db.entitiesAsync.create({
        entity_type: entityType,
        canonical_name: canonicalName,
        description: null,
        properties: { promoted_from_phrase: phrase },
        authority_id: null
      });
      citationIds = await retargetAnnotations(entityId, annotations, userId);
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }

  if (typeof db.saveDatabase === 'function') await db.saveDatabase();
  return { ok: true, entityId, citationIds, annotationsRetargeted: annotations.length };
}

// Retargets the scoped annotations to an existing entity. Validation
// failures return { ok: false, error }; a write failure throws, as the admin
// handler always let it.
async function promotePhraseExisting({ phrase, entityId, scope = {}, userId }) {
  const db = getDb();
  if (!phrase) return { ok: false, error: 'Phrase is required.' };
  if (!Number.isInteger(entityId)) return { ok: false, error: 'Existing entity is required.' };
  const entity = await db.entitiesAsync.getById(entityId);
  if (!entity) return { ok: false, error: 'Entity not found.' };

  const annotations = await getScopedPhraseAnnotations(phrase, scope);
  if (!annotations.length) return { ok: false, error: 'No matching phrase annotations to re-target.' };

  let citationIds = [];
  await db.withTransactionAsync(async () => {
    // Record the promoted phrase on the entity (not as citation evidence).
    await db.entitiesAsync.update(entityId, {
      properties: { ...(entity.properties || {}), promoted_from_phrase: phrase }
    });
    citationIds = await retargetAnnotations(entityId, annotations, userId);
  });

  return { ok: true, entityId, citationIds, annotationsRetargeted: annotations.length };
}

// ── Authorities (bulk merge / delete) ───────────────────────────────────────

// Validates and merges. Without `assertInScope` this is the admin handler's
// behaviour: validate, then merge inside one transaction. With it (manage),
// the scope assertion runs first for every selected authority — the one kept
// included — then validation and the merge, all inside one transaction, so
// a missing authority and an out-of-scope one both end in
// NotInCollectionError (not found) and nothing changes.
// Returns { ok: false, error } or { ok: true, targetAuthorityId, mergeIds }.
async function mergeAuthorities({ ids, targetAuthorityId, assertInScope = null }) {
  const db = getDb();
  const store = db.authoritiesAsync;

  async function validate() {
    const target = await store.getById(targetAuthorityId);
    if (!target) return { ok: false, error: 'The authority to keep was not found.' };
    const mergeIds = ids.filter((id) => id !== targetAuthorityId);
    if (!mergeIds.length) {
      return { ok: false, error: 'Select at least one other authority to merge into the authority to keep.' };
    }
    for (const id of mergeIds) {
      const authority = await store.getById(id);
      if (!authority) return { ok: false, error: 'One selected authority was not found.' };
      if (authority.authority_type !== target.authority_type) {
        return { ok: false, error: 'Bulk merge only supports authorities of the same type.' };
      }
    }
    return { ok: true, targetAuthorityId, mergeIds };
  }

  async function merge(mergeIds) {
    for (const id of mergeIds) {
      await store.mergeAuthorities(targetAuthorityId, id);
    }
  }

  if (!assertInScope) {
    const result = await validate();
    if (!result.ok) return result;
    await db.withTransactionAsync(() => merge(result.mergeIds));
    return result;
  }

  return await db.withTransactionAsync(async () => {
    for (const id of [targetAuthorityId, ...ids.filter((id) => id !== targetAuthorityId)]) {
      await assertInScope(id);
    }
    const result = await validate();
    if (!result.ok) return result;
    await merge(result.mergeIds);
    return result;
  });
}

// Deletes the selected authorities. Without `assertInScope` this is the
// admin handler's loop (missing ids skipped, no transaction). With it
// (manage), every authority is asserted in scope first and the deletes run
// in the same transaction. Returns { deleted }.
async function deleteAuthorities({ ids, assertInScope = null }) {
  const db = getDb();
  const store = db.authoritiesAsync;

  async function remove() {
    let deleted = 0;
    for (const id of ids) {
      const authority = await store.getById(id);
      if (!authority) continue;
      await store.delete(id);
      deleted += 1;
    }
    return { deleted };
  }

  if (!assertInScope) return await remove();

  return await db.withTransactionAsync(async () => {
    for (const id of ids) {
      await assertInScope(id);
    }
    return await remove();
  });
}

module.exports = {
  NotInCollectionError,
  confirmCitation,
  rejectCitation,
  deleteCitation,
  bulkCitations,
  approveSuggestion,
  rejectSuggestion,
  bulkSuggestions,
  decorateSuggestionDisplay,
  decorateSuggestionsDisplay,
  PHRASE_ENTITY_TYPES,
  getScopedPhraseAnnotations,
  promotePhrase,
  promotePhraseExisting,
  mergeAuthorities,
  deleteAuthorities
};
