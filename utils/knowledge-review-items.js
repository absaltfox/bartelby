'use strict';

// Review-queue item decoration and passage preview, shared by the admin
// queue (routes/admin-review.js) and the collection-scoped manage queue
// (routes/manage-knowledge.js, routes/manage-knowledge-actions.js).
//
// Moved out of routes/admin-review.js for #126 (FR2.1): the manage queue
// rendered raw citation rows, so every card showed an empty heading, an
// empty status badge, no preview button and "No passage text was captured"
// (developer-scan F3). Every URL an item carries is built from the caller's
// `urlPrefix`, so the admin queue keeps its /admin/knowledge links and the
// manage queue gets manage-visible ones (FR8). The admin page passes today's
// prefix and keeps the same output.

const { CITATION_APPROVAL_STATUSES } = require('./knowledge-approval');
const { normalizeDocumentAssetsForDelivery } = require('./document-assets');
const { buildComparisonPages, stripPageMarkers } = require('./document-services');

function getDb() {
  return require('../database/db');
}

const ENTITY_TYPE_LABELS = Object.freeze({
  person: 'Person',
  place: 'Place',
  event: 'Event',
  organization: 'Organization',
  topic: 'Topic',
  artifact: 'Artifact',
  claim: 'Claim',
  document: 'Document',
  role: 'Role'
});

function humanizeLabel(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const normalized = text.replace(/_/g, ' ');
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

function entityTypeLabel(value) {
  return ENTITY_TYPE_LABELS[value] || humanizeLabel(value) || 'Entity';
}

function formatDateBounds(earliest, latest) {
  if (earliest && latest) {
    return earliest === latest ? earliest : `${earliest} to ${latest}`;
  }
  return earliest || latest || null;
}

function buildRelationshipWindow(citation) {
  const parts = [];
  const bounds = formatDateBounds(citation.relationship_start_date, citation.relationship_end_date);
  if (bounds) parts.push(bounds);
  if (citation.relationship_date_precision) {
    parts.push(`${humanizeLabel(citation.relationship_date_precision).toLowerCase()} precision`);
  }
  if (citation.relationship_date_qualifier) {
    parts.push(humanizeLabel(citation.relationship_date_qualifier));
  }
  return parts.join(' | ');
}

function buildDateSummary(citation) {
  const parts = [];
  const bounds = formatDateBounds(citation.date_earliest, citation.date_latest);
  if (bounds) parts.push(bounds);
  if (citation.date_precision) {
    parts.push(`${humanizeLabel(citation.date_precision).toLowerCase()} precision`);
  }
  if (citation.date_qualifier) {
    parts.push(humanizeLabel(citation.date_qualifier));
  }
  return parts.join(' | ');
}

function normalizeEvidenceForMatch(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[‘’]/g, '\'')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function passageMentionsEntity(passageText, entityName) {
  const normalizedPassage = normalizeEvidenceForMatch(passageText);
  const normalizedEntity = normalizeEvidenceForMatch(entityName);
  if (!normalizedPassage || !normalizedEntity) return false;
  return normalizedPassage.includes(normalizedEntity);
}

function addEvidenceBlock(item, label, text) {
  const normalizedText = String(text || '').trim();
  if (!normalizedText) return false;
  item.evidence_blocks.push({
    label: String(label || 'Evidence').trim() || 'Evidence',
    text: normalizedText
  });
  return true;
}

function addReviewNote(item, text, tone = 'warn') {
  const normalizedText = String(text || '').trim();
  if (!normalizedText) return;
  item.review_notes.push({
    text: normalizedText,
    tone
  });
}

function addSupportEvidence(item, seenEvidence, label, text) {
  const normalizedText = String(text || '').trim();
  if (!normalizedText) return false;

  const normalizedKey = normalizeEvidenceForMatch(normalizedText);
  if (!normalizedKey) return false;
  if (seenEvidence.has(normalizedKey)) return false;

  seenEvidence.add(normalizedKey);
  return addEvidenceBlock(item, label, normalizedText);
}

function hasPassageSpan(citation) {
  return Number.isInteger(citation.passage_start)
    && Number.isInteger(citation.passage_end)
    && citation.passage_end > citation.passage_start;
}

// The review-queue URL for `urlPrefix` with the given query, in the
// parameter order the admin queue has always used (status, page, kind, ...).
function reviewQueuePath(urlPrefix, params = {}) {
  const url = new URL('http://localhost/');
  Object.entries(params).forEach(([key, value]) => {
    if (value !== null && value !== undefined && value !== '') {
      url.searchParams.set(key, String(value));
    }
  });
  return `${urlPrefix}/review-extractions${url.search}`;
}

function buildDocumentHref(citation, status, page, reviewKind, urlPrefix) {
  if (!citation.document_id) return null;
  const params = new URLSearchParams();
  params.set('back', reviewQueuePath(urlPrefix, {
    status,
    page,
    kind: reviewKind && reviewKind !== 'all' ? reviewKind : null
  }));
  if (citation.transcript_id) {
    params.set('transcript', String(citation.transcript_id));
  }
  if (hasPassageSpan(citation)) {
    params.set('highlightStart', String(citation.passage_start));
    params.set('highlightEnd', String(citation.passage_end));
  }
  return `/documents/${citation.document_id}?${params.toString()}`;
}

function buildPreviewHref(citation, urlPrefix) {
  if (!citation || !citation.id) return null;
  return `${urlPrefix}/review-extractions/${citation.id}/preview`;
}

// Decorates one citation row for the shared review-extractions-list partial.
// `options.urlPrefix` is the surface's knowledge prefix ('/admin/knowledge'
// or '/manage/collections/<id>/knowledge'); the document "back" link and the
// preview URL are built from it.
function buildReviewItem(citation, status, page, reviewKind, options = {}) {
  const urlPrefix = options.urlPrefix || '/admin/knowledge';
  const citationStatus = citation.approval_status || CITATION_APPROVAL_STATUSES.PENDING;
  const kind = citation.date_expression_id
    ? 'date'
    : citation.relationship_id
      ? 'relationship'
      : 'entity';
  const item = {
    ...citation,
    kind,
    kind_label: kind === 'date'
      ? 'Date evidence'
      : kind === 'relationship'
        ? 'Relationship'
        : 'Entity',
    status_label: humanizeLabel(citationStatus),
    status_class: citationStatus === CITATION_APPROVAL_STATUSES.APPROVED
      ? 'status-done'
      : citationStatus === CITATION_APPROVAL_STATUSES.REJECTED
        ? 'status-failed'
        : 'status-running',
    confidence_label: citation.confidence != null
      ? `${Math.round(Number(citation.confidence) * 100)}% confidence`
      : null,
    method_label: citation.approval_method === 'auto'
      ? 'Auto-approved'
      : citation.approval_method === 'manual'
        ? 'Reviewed by a human'
        : null,
    open_passage_href: buildDocumentHref(citation, status, page, reviewKind, urlPrefix),
    preview_passage_href: buildPreviewHref(citation, urlPrefix),
    open_passage_label: hasPassageSpan(citation) ? 'Preview Passage' : 'Preview Document',
    claim_title: '',
    claim_detail: '',
    claim_meta: '',
    claim_explainer: '',
    evidence_blocks: [],
    review_notes: []
  };
  const primaryPassage = String(citation.passage_text || '').trim();
  const seenEvidence = new Set();
  if (addEvidenceBlock(item, 'Primary citation', primaryPassage)) {
    const normalizedPrimary = normalizeEvidenceForMatch(primaryPassage);
    if (normalizedPrimary) {
      seenEvidence.add(normalizedPrimary);
    }
  }

  if (kind === 'relationship') {
    const relationshipPhrase = humanizeLabel(citation.relationship_type || 'related_to').toLowerCase();
    const sourceName = citation.source_name || 'source entity';
    const targetName = citation.target_name || 'target entity';
    const sourceMentioned = passageMentionsEntity(primaryPassage, citation.source_name);
    const targetMentioned = passageMentionsEntity(primaryPassage, citation.target_name);
    const missingSides = [];

    item.claim_title = `${citation.source_name || 'Unknown source'} ${relationshipPhrase} ${citation.target_name || 'Unknown target'}`;
    item.claim_detail = `${entityTypeLabel(citation.source_type)} -> ${entityTypeLabel(citation.target_type)}`;
    item.claim_meta = buildRelationshipWindow(citation);
    item.claim_explainer = 'Approve only when the evidence shows the source, the target, and the claimed relationship in context.';

    if (!sourceMentioned) {
      missingSides.push('source');
      addSupportEvidence(item, seenEvidence, `Source mention (${sourceName})`, citation.source_support_passage_text);
    }
    if (!targetMentioned) {
      missingSides.push('target');
      addSupportEvidence(item, seenEvidence, `Target mention (${targetName})`, citation.target_support_passage_text);
    }

    if (!missingSides.length) {
      addReviewNote(item, 'Primary citation names both sides of the relationship.', 'ok');
    } else if (item.evidence_blocks.length > 1) {
      addReviewNote(
        item,
        `Primary citation is missing the ${missingSides.join(' and ')} mention${missingSides.length > 1 ? 's' : ''}. Review supporting snippets before approving.`,
        'warn'
      );
    } else {
      addReviewNote(
        item,
        `Primary citation is missing the ${missingSides.join(' and ')} mention${missingSides.length > 1 ? 's' : ''}. Use Preview Passage before approving.`,
        'warn'
      );
    }

    return item;
  }

  if (kind === 'date') {
    const datePassageMentionsEntity = passageMentionsEntity(citation.passage_text, citation.entity_name);
    const supportAdded = addSupportEvidence(
      item,
      seenEvidence,
      citation.entity_name ? `Subject mention (${citation.entity_name})` : 'Subject mention',
      citation.entity_support_passage_text
    );

    item.claim_title = `${citation.date_label || 'Date evidence'} applies to ${citation.entity_name || 'this entity'}`;
    item.claim_detail = entityTypeLabel(citation.entity_type);
    item.claim_meta = buildDateSummary(citation);
    item.claim_explainer = 'Approve only when evidence ties the normalized date expression to the subject entity.';

    if (datePassageMentionsEntity) {
      addReviewNote(item, 'Primary citation explicitly names the subject entity.', 'ok');
    } else if (supportAdded) {
      addReviewNote(item, 'Primary date snippet does not name the subject. Review supporting subject mention before approving.', 'warn');
    } else {
      addReviewNote(item, 'Primary date snippet does not name the subject entity. Use Preview Passage before approving.', 'warn');
    }

    return item;
  }

  item.claim_title = `${entityTypeLabel(citation.entity_type)}: ${citation.entity_name || 'Unnamed entity'}`;
  item.claim_detail = 'Canonical graph entity supported by transcript evidence.';
  item.claim_meta = null;
  item.claim_explainer = 'Approve only when the evidence supports creating or keeping this graph node.';
  if (passageMentionsEntity(primaryPassage, citation.entity_name)) {
    addReviewNote(item, 'Primary citation explicitly names this entity.', 'ok');
  } else {
    const supportAdded = addSupportEvidence(
      item,
      seenEvidence,
      citation.entity_name ? `Subject mention (${citation.entity_name})` : 'Subject mention',
      citation.entity_support_passage_text
    );
    if (supportAdded) {
      addReviewNote(item, 'Primary snippet does not name the entity directly. Review supporting subject mention before approving.', 'warn');
    } else {
      addReviewNote(item, 'Primary snippet does not clearly name the entity. Use Preview Passage before approving.', 'warn');
    }
  }
  return item;
}

// ── Passage preview ─────────────────────────────────────────────────────────

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clampNumber(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function findComparisonPageForOffset(comparisonPages, startOffset, endOffset) {
  if (!Array.isArray(comparisonPages) || comparisonPages.length === 0) {
    return null;
  }

  if (Number.isInteger(startOffset)) {
    const exactMatch = comparisonPages.find((page) => startOffset >= page.startOffset && startOffset < page.endOffset);
    if (exactMatch) return exactMatch;

    const overlappingMatch = comparisonPages.find((page) => {
      return Number.isInteger(endOffset)
        && endOffset > page.startOffset
        && startOffset < page.endOffset;
    });
    if (overlappingMatch) return overlappingMatch;
  }

  return comparisonPages[0];
}

function findHighlightRange(pageText, citation, page) {
  const pageContent = String(pageText || '');
  if (!pageContent) {
    return { start: null, end: null };
  }

  if (page && Number.isInteger(citation.passage_start) && Number.isInteger(citation.passage_end)) {
    const start = citation.passage_start - page.startOffset;
    const end = citation.passage_end - page.startOffset;
    if (start >= 0 && end > start && end <= pageContent.length) {
      return { start, end };
    }
  }

  const passageText = String(citation.passage_text || '').trim();
  if (!passageText) {
    return { start: null, end: null };
  }

  const directIndex = pageContent.indexOf(passageText);
  if (directIndex >= 0) {
    return {
      start: directIndex,
      end: directIndex + passageText.length
    };
  }

  const compactPassage = passageText.replace(/\s+/g, ' ').trim();
  if (!compactPassage) {
    return { start: null, end: null };
  }

  const compactMatch = new RegExp(escapeRegExp(compactPassage).replace(/\s+/g, '\\s+'), 'i').exec(pageContent);
  if (compactMatch) {
    return {
      start: compactMatch.index,
      end: compactMatch.index + compactMatch[0].length
    };
  }

  return { start: null, end: null };
}

function findCitationRangeInText(text, citation) {
  const content = String(text || '');
  if (!content) return { start: null, end: null };

  if (Number.isInteger(citation.passage_start) && Number.isInteger(citation.passage_end)) {
    const start = clampNumber(citation.passage_start, 0, content.length);
    const end = clampNumber(citation.passage_end, 0, content.length);
    if (end > start) {
      return { start, end };
    }
  }

  return findHighlightRange(content, citation, { startOffset: 0 });
}

function buildTranscriptFallbackContext(transcript, citation) {
  const content = stripPageMarkers(transcript?.content || '');
  if (!String(content || '').trim()) {
    return null;
  }

  const range = findCitationRangeInText(content, citation);
  if (!Number.isInteger(range.start) || !Number.isInteger(range.end) || range.end <= range.start) {
    const end = Math.min(content.length, 2400);
    return {
      text: content.slice(0, end),
      highlightStart: null,
      highlightEnd: null
    };
  }

  const before = 900;
  const after = 1400;
  const contextStart = Math.max(0, range.start - before);
  const contextEnd = Math.min(content.length, range.end + after);
  return {
    text: content.slice(contextStart, contextEnd),
    highlightStart: range.start - contextStart,
    highlightEnd: range.end - contextStart
  };
}

async function buildPreviewPayload(citation, document, transcript) {
  const normalizedDocument = await normalizeDocumentAssetsForDelivery(document);
  const comparisonPages = buildComparisonPages(normalizedDocument, transcript);
  const focusPage = findComparisonPageForOffset(comparisonPages, citation.passage_start, citation.passage_end);
  const fallbackPage = comparisonPages[0] || null;
  const previewPage = focusPage || fallbackPage;
  const documentParams = new URLSearchParams();
  documentParams.set('transcript', String(transcript.id));
  if (Number.isInteger(citation.passage_start) && Number.isInteger(citation.passage_end) && citation.passage_end > citation.passage_start) {
    documentParams.set('highlightStart', String(citation.passage_start));
    documentParams.set('highlightEnd', String(citation.passage_end));
  }
  const documentHref = `/documents/${normalizedDocument.id}?${documentParams.toString()}`;

  if (!previewPage) {
    const fallbackContext = buildTranscriptFallbackContext(transcript, citation);
    return {
      documentTitle: normalizedDocument.title || `Document #${normalizedDocument.id}`,
      documentHref,
      transcriptId: transcript.id,
      transcriptVersion: transcript.version,
      pageCount: 0,
      focusPageNumber: null,
      pageLabel: fallbackContext ? 'Transcript context' : null,
      pageText: fallbackContext ? fallbackContext.text : '',
      highlightStart: fallbackContext ? fallbackContext.highlightStart : null,
      highlightEnd: fallbackContext ? fallbackContext.highlightEnd : null,
      imagePath: null,
      passageText: String(citation.passage_text || '').trim() || null,
      contextNote: fallbackContext
        ? 'The page segment was unavailable, so Bartelby is showing transcript-wide context around the citation.'
        : null
    };
  }

  let pageText = previewPage.transcriptText || '';
  let highlightRange = findHighlightRange(pageText, citation, previewPage);
  let contextNote = null;
  if (!String(pageText || '').trim()) {
    const fallbackContext = buildTranscriptFallbackContext(transcript, citation);
    if (fallbackContext) {
      pageText = fallbackContext.text;
      highlightRange = {
        start: fallbackContext.highlightStart,
        end: fallbackContext.highlightEnd
      };
      contextNote = 'The selected page segment had no transcript text, so Bartelby is showing transcript-wide context around the citation.';
    }
  }
  const pageCount = comparisonPages.length || 1;

  return {
    documentTitle: normalizedDocument.title || `Document #${normalizedDocument.id}`,
    documentHref,
    transcriptId: transcript.id,
    transcriptVersion: transcript.version,
    pageCount,
    focusPageNumber: previewPage.pageNumber,
    pageLabel: pageCount > 1
      ? `Page ${previewPage.pageNumber} of ${pageCount}`
      : (previewPage.imagePath ? 'Document page' : 'Document text'),
    pageText,
    highlightStart: Number.isInteger(highlightRange.start) ? clampNumber(highlightRange.start, 0, pageText.length) : null,
    highlightEnd: Number.isInteger(highlightRange.end) ? clampNumber(highlightRange.end, 0, pageText.length) : null,
    imagePath: previewPage.imagePath || null,
    passageText: String(citation.passage_text || '').trim() || null,
    contextNote
  };
}

function findParagraphRange(content, start, end) {
  const text = String(content || '');
  if (!text) return { start: null, end: null };
  const safeStart = Number.isInteger(start) && start >= 0 ? Math.min(start, text.length) : 0;
  const safeEnd = Number.isInteger(end) && end > safeStart ? Math.min(end, text.length) : safeStart;
  const before = text.lastIndexOf('\n\n', safeStart);
  const after = text.indexOf('\n\n', safeEnd);
  return {
    start: before >= 0 ? before + 2 : 0,
    end: after >= 0 ? after : text.length
  };
}

async function buildPreviewContext(citation, transcript) {
  const db = getDb();
  const stores = {
    entities: db.entitiesAsync || db.entities || null,
    relationships: db.relationshipsAsync || db.relationships || null,
    entityAliases: db.entityAliasesAsync || db.entityAliases || null,
    authorities: db.authoritiesAsync || db.authorities || null
  };
  const context = {
    coEntities: [],
    relatedRelationships: [],
    authorityMemberships: []
  };
  const involvedEntityIds = new Set();
  if (Number.isInteger(citation.entity_id)) involvedEntityIds.add(citation.entity_id);

  if (Number.isInteger(citation.relationship_id) && stores.relationships?.getById) {
    const rel = await stores.relationships.getById(citation.relationship_id);
    if (rel) {
      involvedEntityIds.add(rel.source_entity_id);
      involvedEntityIds.add(rel.target_entity_id);
      if (stores.relationships.getByEntityIds) {
        const relatedRows = await db.allAsync(`
          SELECT DISTINCT
            r.id,
            r.relationship_type,
            se.canonical_name AS source_name,
            te.canonical_name AS target_name
          FROM relationships r
          JOIN citations c ON c.relationship_id = r.id
          JOIN entities se ON se.id = r.source_entity_id
          JOIN entities te ON te.id = r.target_entity_id
          WHERE r.id != ?
            AND c.document_id = ?
            AND c.transcript_id = ?
            AND c.approval_status IN ('approved', 'pending')
            AND (
              r.source_entity_id IN (?, ?)
              OR r.target_entity_id IN (?, ?)
              OR r.expressed_by_entity_id IN (?, ?)
              OR r.described_subject_entity_id IN (?, ?)
            )
          ORDER BY c.created_at DESC
          LIMIT 8
        `, [
          rel.id,
          citation.document_id,
          citation.transcript_id,
          rel.source_entity_id, rel.target_entity_id,
          rel.source_entity_id, rel.target_entity_id,
          rel.source_entity_id, rel.target_entity_id,
          rel.source_entity_id, rel.target_entity_id
        ]);
        context.relatedRelationships = relatedRows.map((row) => ({
          id: row.id,
          relationshipType: row.relationship_type,
          sourceName: row.source_name,
          targetName: row.target_name
        }));
      }
    }
  }

  if (citation.document_id && citation.transcript_id) {
    const paragraph = findParagraphRange(transcript?.content, citation.passage_start, citation.passage_end);
    const paragraphFilter = Number.isInteger(paragraph.start) && Number.isInteger(paragraph.end)
      ? 'AND c.passage_start IS NOT NULL AND c.passage_end IS NOT NULL AND c.passage_end > ? AND c.passage_start < ?'
      : '';
    const paragraphParams = paragraphFilter ? [paragraph.start, paragraph.end] : [];
    const coEntityRows = await db.allAsync(`
      SELECT DISTINCT e.id, e.canonical_name, e.entity_type
      FROM entities e
      JOIN citations c ON c.entity_id = e.id
      WHERE c.document_id = ?
        AND c.transcript_id = ?
        AND c.approval_status IN ('approved', 'pending')
        ${paragraphFilter}
      ORDER BY e.entity_type, e.canonical_name
      LIMIT 16
    `, [citation.document_id, citation.transcript_id, ...paragraphParams]);
    context.coEntities = coEntityRows
      .filter((entity) => !involvedEntityIds.has(entity.id))
      .slice(0, 12)
      .map((entity) => ({
        id: entity.id,
        canonicalName: entity.canonical_name,
        entityType: entity.entity_type
      }));
  }

  for (const entityId of involvedEntityIds) {
    const entity = stores.entities?.getById ? await stores.entities.getById(entityId) : null;
    if (!entity) continue;
    const [authority, aliases] = await Promise.all([
      entity.authority_id && stores.authorities?.getById ? stores.authorities.getById(entity.authority_id) : null,
      stores.entityAliases?.getByEntityId ? stores.entityAliases.getByEntityId(entityId) : []
    ]);
    context.authorityMemberships.push({
      entityId,
      entityName: entity.canonical_name,
      entityType: entity.entity_type,
      authorityId: authority?.id || null,
      authorityName: authority?.canonical_name || null,
      aliases: (aliases || []).slice(0, 6).map((alias) => alias.alias)
    });
  }

  return context;
}

// The preview endpoint's whole body, shared by the admin and manage routes.
// Returns { status, body } so each route sends it unchanged. The caller has
// already parsed the id and, on the manage surface, checked it is in the
// collection.
async function buildCitationPreviewResponse(id) {
  const db = getDb();
  const citations = db.citationsAsync || db.citations || null;
  const documents = db.documentsAsync || db.documents || null;
  const transcripts = db.transcriptsAsync || db.transcripts || null;

  if (!citations || typeof citations.getById !== 'function') {
    return { status: 503, body: { ok: false, error: 'Citation preview is not wired yet.' } };
  }
  if (!documents || typeof documents.getById !== 'function' || !transcripts || typeof transcripts.getById !== 'function') {
    return { status: 503, body: { ok: false, error: 'Document preview is not wired yet.' } };
  }

  const citation = await citations.getById(id);
  if (!citation) {
    return { status: 404, body: { ok: false, error: 'Citation not found.' } };
  }

  if (!citation.document_id || !citation.transcript_id) {
    return { status: 422, body: { ok: false, error: 'This citation does not have document preview data.' } };
  }

  const [document, transcript] = await Promise.all([
    documents.getById(citation.document_id),
    transcripts.getById(citation.transcript_id)
  ]);

  if (!document || !transcript) {
    return { status: 404, body: { ok: false, error: 'The source document or transcript is no longer available.' } };
  }

  const [preview, context] = await Promise.all([
    buildPreviewPayload(citation, document, transcript),
    buildPreviewContext(citation, transcript)
  ]);
  return {
    status: 200,
    body: {
      ok: true,
      citationId: id,
      preview: {
        ...preview,
        context
      }
    }
  };
}

module.exports = {
  buildReviewItem,
  reviewQueuePath,
  humanizeLabel,
  buildPreviewPayload,
  buildPreviewContext,
  buildCitationPreviewResponse
};
