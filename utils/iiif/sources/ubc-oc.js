'use strict';

const config = require('../../../config');
const { fetchWithTimeout } = require('../../http-client');
const { fetchIiifJson, TRANSIENT_STATUSES } = require('../client');
const { parseManifest } = require('../parser');

// UBC Open Collections enumeration adapter. UBC exposes no crawlable IIIF
// Collection; you list a collection's items via the Research API and build a
// per-item IIIF manifest URL. Item ids look like "1.0362307"; the IIIF API
// needs the dots replaced with dashes:
//   {UBC_OC_IMAGE_BASE}/presentation/{prefix}.{collection}.1-0362307.0000/manifest
// (the `.0000` compound-object suffix and dot→dash transform are confirmed in
// UBC's own integration demo).
//
// UBC serves each item from one of two repositories, named by the IIIF id
// prefix (intent 261221-ubc-dams-migration):
//   - DSpace     `dams.`  where UBC is moving collections (royalfisk moved);
//   - CONTENTdm  `cdm.`   the original repository, which answers 500 for an
//                         item that has moved.
// The repository is decided per item at sync time by probeItem (FR1.1): DSpace
// first, then CONTENTdm on a definitive miss. The prefix is never configured;
// the host is (FR1.5).
//
// NOTE: the exact response wrapper of `/collections/{id}/items` is not fully
// pinned in UBC's public docs, so `parseItemsPage` is defensive across likely
// shapes; confirm against a live response (needs a registered api_key).

const DEFAULT_PAGE_SIZE = 100;
const DSPACE = 'dams';
const CONTENTDM = 'cdm';
// Probe order (FR1.1): DSpace first, then CONTENTdm.
const REPOSITORIES = [DSPACE, CONTENTDM];

function repositoryPrefix(repository) {
  return repository === DSPACE ? DSPACE : CONTENTDM;
}

function dashedItemId(itemId) {
  return String(itemId).replace(/\./g, '-');
}

function trimBase(base) {
  return String(base).replace(/\/+$/, '');
}

// Manifests and images both come from UBC_OC_IMAGE_BASE (config.iiif.ubcImageBase),
// read at call time, so a test stub can stand in for both and the image proxy's
// origin allow-list stays correct (FR1.5; DEPLOY.md "IIIF images").
function presentationBase() {
  return `${trimBase(config.iiif.ubcImageBase)}/presentation`;
}

// `repository` defaults to CONTENTdm so older callers keep their URLs.
function itemIdToManifestUrl(collection, itemId, repository = CONTENTDM) {
  return `${presentationBase()}/${repositoryPrefix(repository)}.${collection}.${dashedItemId(itemId)}.0000/manifest`;
}

// Both URL forms of one item key, DSpace first. The ledger check matches
// either, so an item imported under `cdm.` is not imported again once it
// answers under `dams.` (FR3.1, R-05).
function manifestUrlsFor(collection, itemId) {
  return REPOSITORIES.map((repository) => itemIdToManifestUrl(collection, itemId, repository));
}

// Read the repository and item key back out of a stored manifest URL
// (`.../presentation/{prefix}.{collection}.{dashed}.0000/manifest`). Used for
// documents imported before iiif_repository was recorded (FR2.2), and for
// documents with no iiif_item_id. Returns null when the URL is not that shape.
function parseManifestUrl(url) {
  const m = /\/presentation\/(dams|cdm)\.([^./]+)\.([^/]+)\.0000\/manifest$/.exec(String(url || ''));
  if (!m) return null;
  return { repository: m[1], collection: m[2], dashedItemId: m[3] };
}

// Build a working IIIF Image API URL for a given page of a UBC item.
//
// UBC's CONTENTdm manifests DECLARE per-canvas image services with an extra
// `.0000` segment (e.g. cdm.royalfisk.1-0040134.0000.0000) that 404s. The
// service that actually resolves is {prefix}.{coll}.{itemDashed}.{canvasIndex:04d},
// verified live against royalfisk under both prefixes (pages .0000/.0001/.0002).
// So we DERIVE the image id from the item id + canvas order rather than
// trusting the manifest's declared service['@id'] (which utils/iiif/parser.js
// buildImageUrl uses for generic, spec-compliant sources).
//
// The image host defaults to UBC_OC_IMAGE_BASE (config.iiif.ubcImageBase),
// read at call time: the IIIF image proxy only fetches stored URLs on that same
// origin, so the importer and the proxy cannot drift apart (#72, FR4; DEPLOY.md
// "IIIF images").
function buildItemImageServiceBase(collection, itemId, canvasIndex, repository = CONTENTDM, imageBase = config.iiif.ubcImageBase) {
  const page = String(canvasIndex).padStart(4, '0');
  return `${trimBase(imageBase)}/image/${repositoryPrefix(repository)}.${collection}.${dashedItemId(itemId)}.${page}`;
}

function buildItemImageUrl(collection, itemId, canvasIndex, size = 'full', repository = CONTENTDM, imageBase = config.iiif.ubcImageBase) {
  return `${buildItemImageServiceBase(collection, itemId, canvasIndex, repository, imageBase)}/full/${size}/0/default.jpg`;
}

// Classify one manifest request by HTTP status, never by message text (R-01):
//   'answers'   200 that parses as a manifest with at least one canvas
//   'miss'      200 that does not parse or has no canvas; 404, 410, 500 and
//               every other 4xx/5xx not listed as transient
//   'transient' 408, 429, 502, 503, 504, 529, network error, timeout
// `result` is `{ doc }` for a fetched body or `{ error }` for a thrown error.
// Redirects are followed by the client, so they land on one of these rows.
function classifyManifestResult(result = {}) {
  if (result.error) {
    const err = result.error;
    if (Number.isInteger(err.status)) {
      if (err.status >= 200 && err.status < 300) return 'miss'; // a 200 whose body did not parse
      return TRANSIENT_STATUSES.has(err.status) ? 'transient' : 'miss';
    }
    if (typeof err.transient === 'boolean') return err.transient ? 'transient' : 'miss';
    // An error with neither (an injected fetcher, a lower-level throw) falls
    // back to the shared message check.
    const { isTransientError } = require('../../worker-runtime');
    return isTransientError(err) ? 'transient' : 'miss';
  }
  const doc = result.doc;
  if (!doc || typeof doc !== 'object') return 'miss';
  let manifest;
  try {
    manifest = parseManifest(doc);
  } catch (_err) {
    return 'miss';
  }
  return manifest.canvases.length > 0 ? 'answers' : 'miss';
}

// Find which repository serves an item (FR1.1). Requests the DSpace manifest,
// then the CONTENTdm manifest on a definitive miss: at most two requests per
// item (NFR2). Returns
//   { repository, manifestUrl, manifest }   the first repository that answers
//                                           (manifest is parsed);
//   { unavailable: true, statuses }         both gave a definitive miss
//                                           (statuses: { dams, cdm }, null for
//                                           a body that did not parse);
// and throws the request's error, marked transient, on a transient failure,
// which proves nothing about either repository (FR1.3).
async function probeItem(collection, itemId, deps = {}) {
  const fetchJson = deps.fetchJson || fetchIiifJson;
  const statuses = {};
  for (const repository of REPOSITORIES) {
    const manifestUrl = itemIdToManifestUrl(collection, itemId, repository);
    let result;
    try {
      result = { doc: await fetchJson(manifestUrl, { timeoutMs: config.iiif.requestTimeoutMs }) };
    } catch (error) {
      result = { error };
    }
    const outcome = classifyManifestResult(result);
    if (outcome === 'answers') {
      return { repository, manifestUrl, manifest: parseManifest(result.doc) };
    }
    if (outcome === 'transient') {
      result.error.transient = true;
      throw result.error;
    }
    statuses[repository] = result.error
      ? (Number.isInteger(result.error.status) ? result.error.status : null)
      : 200;
  }
  return { unavailable: true, statuses };
}

// UBC FullText is lightly marked-up HTML (<br>, <sup>, [sic], entities).
// Normalize to plain text suitable for a transcript body.
function cleanFullText(html) {
  if (html == null) return null;
  let s = String(html);
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/p>/gi, '\n\n');
  s = s.replace(/<[^>]+>/g, '');            // strip remaining tags (keeps <sup> contents)
  s = s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return s || null;
}

function firstText(v) {
  if (v == null) return null;
  if (typeof v === 'string') return v.trim() || null;
  if (Array.isArray(v)) return firstText(v[0]);
  if (typeof v === 'object' && v.value != null) return firstText(v.value);
  return null;
}

// Extract item records from a list-response page, tolerant of the wrapper key.
function parseItemsPage(json) {
  const arr = Array.isArray(json)
    ? json
    : (json && (json.data || json.items || json.docs || json.results)) || [];
  const out = [];
  for (const raw of (Array.isArray(arr) ? arr : [])) {
    if (!raw) continue;
    const itemId = raw._id || raw.id || null;
    if (!itemId) continue;
    out.push({
      itemId,
      title: firstText(raw.Title) || firstText(raw.title) || null,
      fullText: firstText(raw.FullText) || firstText(raw.full_text) || null,
      metadata: raw
    });
  }
  return out;
}

async function fetchItemsPage(source, offset, limit) {
  const base = source.search_base_url || config.iiif.ubcSearchBase;
  const apiKey = source.api_key || config.iiif.ubcApiKey;
  const url = new URL(`${String(base).replace(/\/+$/, '')}/collections/${encodeURIComponent(source.collection_identifier)}/items`);
  if (apiKey) url.searchParams.set('api_key', apiKey); // stays on the list call only — never on stored manifest/image URLs
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('offset', String(offset));
  const resp = await fetchWithTimeout(url.toString(), {
    timeoutMs: config.iiif.requestTimeoutMs,
    headers: { Accept: 'application/json' }
  });
  if (!resp.ok) {
    // Include the status so isTransientError can classify 5xx/429.
    throw new Error(`UBC_OC_ENUM_FAILED: ${resp.status} for collection ${source.collection_identifier} (offset ${offset})`);
  }
  return resp.json();
}

// UBC's high-quality human FullText lives in the item-DETAIL endpoint
// (GET /collections/{id}/items/{itemId}?api_key=), NOT the list page — the list
// FullText is typically absent (confirmed live against royalfisk). The sync
// worker calls this per item to obtain the transcript body. `deps.fetchDetail`
// is injectable for testing.
async function fetchItemDetail(source, itemId, deps = {}) {
  if (deps.fetchDetail) return await deps.fetchDetail(source, itemId);
  const base = source.search_base_url || config.iiif.ubcSearchBase;
  const apiKey = source.api_key || config.iiif.ubcApiKey;
  const url = new URL(`${String(base).replace(/\/+$/, '')}/collections/${encodeURIComponent(source.collection_identifier)}/items/${encodeURIComponent(itemId)}`);
  if (apiKey) url.searchParams.set('api_key', apiKey); // list/detail call only — never on stored URLs
  const resp = await fetchWithTimeout(url.toString(), {
    timeoutMs: config.iiif.requestTimeoutMs,
    headers: { Accept: 'application/json' }
  });
  if (!resp.ok) {
    throw new Error(`UBC_OC_DETAIL_FAILED: ${resp.status} for item ${itemId}`);
  }
  return resp.json();
}

// Returns cleaned plain-text FullText for an item, or null when absent.
async function fetchItemFullText(source, itemId, deps = {}) {
  const detail = await fetchItemDetail(source, itemId, deps);
  const record = detail && (detail.data || detail.item || detail) || {};
  const raw = firstText(record.FullText) || firstText(record.full_text) || null;
  return cleanFullText(raw);
}

// Async generator: yields { manifestUrl, itemId, title, fullText, metadata, offset }.
// `manifestUrl` is the CONTENTdm form, kept for callers that do not probe; the
// sync worker asks probeItem which repository answers.
// `deps.fetchPage(source, offset, limit)` is injectable for testing.
//
// Resume (FR6.1): the worker saves the page offset of the last imported item
// in iiif_sources.cursor (TEXT), and enumeration starts from it. Re-sync
// clears it. A non-numeric legacy value restarts at 0, which the ledger makes
// safe.
async function* enumerateManifestRefs(source, deps = {}) {
  const fetchPage = deps.fetchPage || fetchItemsPage;
  const limit = Number(source.page_size) || DEFAULT_PAGE_SIZE;
  const cap = config.iiif.maxManifestsPerSync || 0;
  let offset = Number(source.cursor) || 0;
  let emitted = 0;

  for (;;) {
    const page = await fetchPage(source, offset, limit);
    const items = parseItemsPage(page);
    if (items.length === 0) break;
    for (const it of items) {
      yield {
        manifestUrl: itemIdToManifestUrl(source.collection_identifier, it.itemId),
        itemId: it.itemId,
        title: it.title,
        fullText: it.fullText,
        metadata: it.metadata,
        offset
      };
      emitted += 1;
      if (cap && emitted >= cap) return;
    }
    if (items.length < limit) break; // short page → last page
    offset += limit;
  }
}

module.exports = {
  DSPACE, CONTENTDM, REPOSITORIES,
  enumerateManifestRefs, itemIdToManifestUrl, manifestUrlsFor, parseManifestUrl,
  buildItemImageUrl, buildItemImageServiceBase,
  classifyManifestResult, probeItem,
  cleanFullText, parseItemsPage, firstText, fetchItemDetail, fetchItemFullText
};
