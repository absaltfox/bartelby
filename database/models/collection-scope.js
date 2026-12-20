'use strict';

// collection-scope check family (#125, NFR1).
//
// Answers "is this knowledge-graph item in collection C?" for the manage
// knowledge routes (/manage/collections/:collectionId/knowledge/...). The
// curator-access predicates (./curator-access.js) answer a different
// question, "may this user curate this row in SOME collection", and never
// take the collection from the URL (developer-scan F2), so the manage routes
// use these checks instead, after requireCollectionRole('manager') has
// established the user's role on C.
//
// One check per kind, each a single SQL query through document_collections,
// shared by the single, bulk and inverse actions so the guards stay
// symmetric (docs/development-principles.md "Guards must be symmetric").
// Every check returns false for a missing row or a malformed id, so an
// out-of-scope item and a nonexistent one get the same answer
// (docs/development-principles.md "Access predicates fail closed";
// docs/knowledge-graph-design.md "Relaxed-auth pattern for in-scope POSTs").
//
// Definitions (requirements "In the collection", Q4):
//   - citation: its own document_id is in C;
//   - entity: it has at least one citation from a document in C;
//   - suggestion: its entity is in C;
//   - phrase: an annotation with that normalized phrase sits in a document
//     in C (the same normalizer the promote handlers match on);
//   - authority "wholly in C" (Q2, Q6): it has linked entities, they carry at
//     least one citation, and every citation of every linked entity (entity,
//     relationship and date-expression citations) comes from a document in
//     C. A document also in other collections still counts
//     (docs/knowledge-graph-design.md "Multi-collection document
//     consequence").
//
// No table, column or index is added: the queries use the existing
// citations, entities, relationships, date_expressions,
// authority_link_suggestions, sentiment_annotations and
// document_collections tables.

const { normalizePhraseSql } = require('./sentiment');

function toPositiveInt(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    return parseInt(value, 10);
  }
  return null;
}

function collectionScopeFactory({ getAsync, allAsync }) {
  async function exists(sql, params) {
    const row = await getAsync(sql, params);
    return !!row;
  }

  async function citationInCollection(citationId, collectionId) {
    const id = toPositiveInt(citationId);
    const cid = toPositiveInt(collectionId);
    if (!id || !cid) return false;
    return exists(`
      SELECT 1
      FROM citations c
      INNER JOIN document_collections dc ON dc.document_id = c.document_id
      WHERE c.id = ? AND dc.collection_id = ?
      LIMIT 1
    `, [id, cid]);
  }

  async function entityInCollection(entityId, collectionId) {
    const id = toPositiveInt(entityId);
    const cid = toPositiveInt(collectionId);
    if (!id || !cid) return false;
    return exists(`
      SELECT 1
      FROM citations c
      INNER JOIN document_collections dc ON dc.document_id = c.document_id
      WHERE c.entity_id = ? AND dc.collection_id = ?
      LIMIT 1
    `, [id, cid]);
  }

  async function suggestionInCollection(suggestionId, collectionId) {
    const id = toPositiveInt(suggestionId);
    const cid = toPositiveInt(collectionId);
    if (!id || !cid) return false;
    return exists(`
      SELECT 1
      FROM authority_link_suggestions s
      INNER JOIN citations c ON c.entity_id = s.entity_id
      INNER JOIN document_collections dc ON dc.document_id = c.document_id
      WHERE s.id = ? AND dc.collection_id = ?
      LIMIT 1
    `, [id, cid]);
  }

  // FR5.1: the card-context endpoint keeps only the requested suggestions
  // that are in C, in request order, so an out-of-scope id is left out
  // exactly as a nonexistent one would be.
  async function filterSuggestionIdsInCollection(suggestionIds, collectionId) {
    const cid = toPositiveInt(collectionId);
    const ids = [...new Set((suggestionIds || []).map(toPositiveInt).filter(Boolean))];
    if (!cid || !ids.length) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = await allAsync(`
      SELECT DISTINCT s.id
      FROM authority_link_suggestions s
      INNER JOIN citations c ON c.entity_id = s.entity_id
      INNER JOIN document_collections dc ON dc.document_id = c.document_id
      WHERE s.id IN (${placeholders}) AND dc.collection_id = ?
    `, [...ids, cid]);
    const inScope = new Set(rows.map((row) => Number(row.id)));
    return ids.filter((id) => inScope.has(id));
  }

  // Build and Test loop-back 1 (#125 FR8, R-05): of the given entities,
  // which have at least one APPROVED entity citation in a document of C?
  // The public entity page (routes/entities.js) opens only for a viewer who
  // can see an approved citation, so the manage Entities page links only
  // these; one batched, read-only query per page of entities. Returns the
  // matching ids in request order; a malformed id or collection is left out.
  async function filterEntityIdsWithApprovedCitationInCollection(entityIds, collectionId) {
    const cid = toPositiveInt(collectionId);
    const ids = [...new Set((entityIds || []).map(toPositiveInt).filter(Boolean))];
    if (!cid || !ids.length) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = await allAsync(`
      SELECT DISTINCT c.entity_id
      FROM citations c
      INNER JOIN document_collections dc ON dc.document_id = c.document_id
      WHERE c.entity_id IN (${placeholders})
        AND c.approval_status = 'approved'
        AND dc.collection_id = ?
    `, [...ids, cid]);
    const withApproved = new Set(rows.map((row) => Number(row.entity_id)));
    return ids.filter((id) => withApproved.has(id));
  }

  // Callers pass the phrase already normalized with
  // db.normalizeSentimentPhrase; the SQL side uses the shared
  // normalizePhraseSql so both sides agree (the same pairing
  // documentCollectionsAsync.listCollectionsWithPhraseAnnotation uses).
  async function phraseInCollection(normalizedPhrase, collectionId) {
    const cid = toPositiveInt(collectionId);
    const phrase = typeof normalizedPhrase === 'string' ? normalizedPhrase : '';
    if (!cid || !phrase) return false;
    return exists(`
      SELECT 1
      FROM sentiment_annotations sa
      INNER JOIN document_collections dc ON dc.document_id = sa.document_id
      WHERE sa.target_kind = 'phrase'
        AND ${normalizePhraseSql('sa.target_phrase')} = ?
        AND dc.collection_id = ?
      LIMIT 1
    `, [phrase, cid]);
  }

  // Wholly in C (FR7). An authority with no linked entities, or whose
  // members carry no citation at all, is never wholly in a collection, so
  // only admins can act on it: an evidence-free authority would otherwise be
  // "wholly in" every collection at once. Relationship citations count for
  // every entity the relationship names (source, target, speaker, described
  // subject). Callers that act on the answer run this inside the write's
  // transaction (db.withTransactionAsync routes getAsync through the
  // transaction driver), so a citation added between check and write cannot
  // slip through.
  async function authorityWhollyInCollection(authorityId, collectionId) {
    const id = toPositiveInt(authorityId);
    const cid = toPositiveInt(collectionId);
    if (!id || !cid) return false;
    const row = await getAsync(`
      WITH members AS (
        SELECT id FROM entities WHERE authority_id = ?
      ),
      member_citations AS (
        SELECT c.id, c.document_id
        FROM citations c
        WHERE c.entity_id IN (SELECT id FROM members)
        UNION
        SELECT c.id, c.document_id
        FROM citations c
        INNER JOIN relationships r ON r.id = c.relationship_id
        WHERE r.source_entity_id IN (SELECT id FROM members)
           OR r.target_entity_id IN (SELECT id FROM members)
           OR r.expressed_by_entity_id IN (SELECT id FROM members)
           OR r.described_subject_entity_id IN (SELECT id FROM members)
        UNION
        SELECT c.id, c.document_id
        FROM citations c
        INNER JOIN date_expressions de ON de.id = c.date_expression_id
        WHERE de.entity_id IN (SELECT id FROM members)
      )
      SELECT
        (SELECT COUNT(*) FROM members) AS member_count,
        (SELECT COUNT(*) FROM member_citations) AS citation_count,
        (
          SELECT COUNT(*)
          FROM member_citations mc
          WHERE mc.document_id IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM document_collections dc
               WHERE dc.document_id = mc.document_id AND dc.collection_id = ?
             )
        ) AS outside_count
    `, [id, cid]);
    if (!row) return false;
    return Number(row.member_count) > 0
      && Number(row.citation_count) > 0
      && Number(row.outside_count) === 0;
  }

  return {
    citationInCollection,
    entityInCollection,
    suggestionInCollection,
    filterSuggestionIdsInCollection,
    filterEntityIdsWithApprovedCitationInCollection,
    phraseInCollection,
    authorityWhollyInCollection
  };
}

module.exports = { collectionScopeFactory, toPositiveInt };
