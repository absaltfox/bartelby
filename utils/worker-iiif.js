'use strict';

const config = require('../config');
const { isTransientError, sleep } = require('./worker-runtime');
const { describeError } = require('./error-detail');
const { parseManifest } = require('./iiif/parser');
const { fetchIiifJson } = require('./iiif/client');
const ubcOc = require('./iiif/sources/ubc-oc');

// Registry of source adapters, keyed by iiif_sources.source_type. Each adapter
// exposes enumerateManifestRefs + UBC-shaped image/full-text helpers behind a
// stable seam so this cycle stays source-agnostic (plan: source-adapter seam).
const DEFAULT_ADAPTERS = { ubc_oc: ubcOc };

const HEARTBEAT_INTERVAL_MS = 20000;

// A source requeued this many times in a row for transient errors, with no
// item imported in between, is failed instead of requeued again: a persistent
// 503 or 429 used to loop on the 5-second tick forever (FR6.2).
const IIIF_MAX_TRANSIENT_REQUEUES = 5;

// FR4.2 / R-06: how a sync ends when no item answered at all.
const NO_ITEMS_ANSWERED = 'No items answered under DSpace or CONTENTdm';
const NO_ITEMS_ANSWERED_OUTAGE = `${NO_ITEMS_ANSWERED}; UBC returned server errors, so it may be having an outage. Re-sync later.`;

const REPOSITORY_LABELS = { dams: 'DSpace', cdm: 'CONTENTdm', manifest: 'manifest' };

function describeMisses(statuses) {
  return Object.keys(statuses || {}).map((key) => {
    const status = statuses[key];
    const label = REPOSITORY_LABELS[key] || key;
    return `${label} ${Number.isInteger(status) && status !== 200 ? status : 'no usable manifest'}`;
  }).join(', ');
}

// Which repository serves this item, and its parsed manifest. UBC adapters
// probe DSpace then CONTENTdm (utils/iiif/sources/ubc-oc.js probeItem, FR1.1).
// An adapter with one URL per item fetches ref.manifestUrl and classifies it
// the same way, by status (R-01). Either returns { unavailable, statuses } on
// a definitive miss and throws only transient errors.
async function resolveItem(adapter, source, ref, fetchJson) {
  if (typeof adapter.probeItem === 'function') {
    return await adapter.probeItem(source.collection_identifier, ref.itemId, { fetchJson });
  }
  let result;
  try {
    result = { doc: await fetchJson(ref.manifestUrl, { timeoutMs: config.iiif.requestTimeoutMs }) };
  } catch (error) {
    result = { error };
  }
  const outcome = ubcOc.classifyManifestResult(result);
  if (outcome === 'answers') {
    return { repository: null, manifestUrl: ref.manifestUrl, manifest: parseManifest(result.doc) };
  }
  if (outcome === 'transient') {
    result.error.transient = true;
    throw result.error;
  }
  const status = result.error ? result.error.status : 200;
  return { unavailable: true, statuses: { manifest: Number.isInteger(status) ? status : null } };
}

// One claim-and-crawl cycle for the IIIF sync worker (modeled on
// utils/worker-extraction.js runExtractionWorkerCycle). Claims one queued
// iiif_source, enumerates its manifests, and creates one PURE-REFERENCE
// document per not-yet-imported manifest: image URLs point at the remote IIIF
// Image API (never downloaded), canvases become pages, and UBC FullText — when
// present — is written as the is_best transcript. It does NOT enqueue LLM
// transcription; that is the separate admin-triggered batch button
// (docs/background-jobs.md, plan "Locked decision 2026-07-15b"). The ledger
// (iiif_imported_manifests) makes a re-sync create zero duplicates.
//
// UBC repository move (intent 261221-ubc-dams-migration): each item is
// imported from whichever repository serves it, DSpace (`dams.`) or CONTENTdm
// (`cdm.`), and one item neither serves is skipped instead of failing the
// whole source (FR1, FR4). Moved documents already imported are repaired by
// the separate admin "Check repository" job (utils/worker-iiif-check.js).
//
// `deps` are injectable for testing: { db, fetchJson, adapters, adapterDeps }.
async function runIiifSyncCycle(deps = {}) {
  const {
    iiifSourcesAsync,
    documentsAsync,
    documentCollectionsAsync,
    transcriptsAsync
  } = deps.db || require('../database/db');

  const fetchJson = deps.fetchJson || fetchIiifJson;
  const adapters = deps.adapters || DEFAULT_ADAPTERS;
  const adapterDeps = deps.adapterDeps || {};

  let source = null;
  try {
    source = await iiifSourcesAsync.claimNextQueued();
    if (!source) return;

    const log = (line) => iiifSourcesAsync.appendLog(source.id, line);
    await log(`Starting IIIF sync (source ${source.id}, ${source.source_type}, collection ${source.collection_id})`);

    const adapter = adapters[source.source_type];
    if (!adapter) throw new Error(`Unknown IIIF source_type: ${source.source_type}`);

    const size = source.image_size || config.iiif.transcriptionImageSize;
    const repositoryAware = typeof adapter.probeItem === 'function';
    let imported = source.manifests_imported || 0;
    // Skips accumulate across requeues of one sync and are reset by Re-sync.
    // A requeue in the middle of a page counts that page's skips again (plan
    // Assumptions).
    let skipped = source.items_skipped || 0;
    // manifests_total (the denominator) counts from the resumed page: the
    // items before it were seen by an earlier run of this sync (FR6.1).
    let seen = Number(source.cursor) || 0;
    let seenThisRun = 0;
    let presentThisRun = 0;
    let sawServerError = false;
    let lastHeartbeat = Date.now();

    for await (const ref of adapter.enumerateManifestRefs(source, adapterDeps)) {
      seen += 1;
      seenThisRun += 1;
      if (Date.now() - lastHeartbeat > HEARTBEAT_INTERVAL_MS) {
        await iiifSourcesAsync.updateHeartbeat(source.id);
        lastHeartbeat = Date.now();
      }

      // Ledger gate, before any request to UBC (FR3.2). UBC items are matched
      // by item key under either repository prefix, so an item imported as
      // `cdm.` is not imported again after it moves to `dams.` (FR3.1).
      const alreadyImported = repositoryAware
        ? await iiifSourcesAsync.itemImported(source.id, source.collection_identifier, ref.itemId)
        : await iiifSourcesAsync.manifestImported(source.id, ref.manifestUrl);
      if (alreadyImported) {
        presentThisRun += 1;
        continue;
      }

      // Fetch the manifest only for canvas count + label/rights metadata. UBC's
      // declared per-canvas image services are broken, so image URLs are DERIVED
      // via the adapter (buildItemImageUrl), not read from the manifest.
      let found;
      try {
        found = await resolveItem(adapter, source, ref, fetchJson);
      } catch (itemErr) {
        if (isTransientError(itemErr)) throw itemErr; // requeue; a blip proves nothing (FR1.3)
        found = { unavailable: true, reason: itemErr.message };
      }

      // FR4.1: an item neither repository serves, or whose manifest fails in
      // any other non-transient way, is logged and skipped. No ledger row is
      // written, so a later re-sync tries it again.
      if (found.unavailable) {
        skipped += 1;
        if (Object.values(found.statuses || {}).some((s) => Number.isInteger(s) && s >= 500)) {
          sawServerError = true;
        }
        await log(`Skipped ${source.collection_identifier} ${ref.itemId} (unavailable at UBC): ${found.reason || describeMisses(found.statuses)}`);
        await iiifSourcesAsync.updateProgress(source.id, { manifests_total: seen, items_skipped: skipped });
        if (config.iiif.crawlDelayMs) await sleep(config.iiif.crawlDelayMs);
        continue;
      }

      // Every stored URL comes from the repository that answered (FR1.4).
      const repository = found.repository || undefined;
      const manifest = found.manifest;
      const canvasCount = Math.max(manifest.canvases.length, 1);

      const imageUrls = [];
      for (let i = 0; i < canvasCount; i++) {
        imageUrls.push(adapter.buildItemImageUrl(source.collection_identifier, ref.itemId, i, size, repository));
      }

      // FullText: prefer what the adapter surfaced during enumeration; otherwise
      // fetch the item-detail endpoint (UBC keeps FullText there, not in the list).
      let fullText = ref.fullText ? adapter.cleanFullText(ref.fullText) : null;
      if (!fullText && typeof adapter.fetchItemFullText === 'function') {
        try {
          fullText = await adapter.fetchItemFullText(source, ref.itemId, adapterDeps);
        } catch (detailErr) {
          if (isTransientError(detailErr)) throw detailErr; // let the cycle requeue
          await log(`FullText fetch failed for ${ref.itemId} (non-fatal): ${detailErr.message}`);
        }
      }

      const imageServiceBase = typeof adapter.buildItemImageServiceBase === 'function'
        ? adapter.buildItemImageServiceBase(source.collection_identifier, ref.itemId, 0, repository)
        : null;

      const metadata = {
        document_type: 'letter',
        iiif_manifest_id: manifest.id || found.manifestUrl,
        iiif_manifest_url: found.manifestUrl,
        iiif_source_id: source.id,
        iiif_source_type: source.source_type,
        iiif_collection_identifier: source.collection_identifier,
        iiif_item_id: ref.itemId,
        iiif_image_service: imageServiceBase,
        // UBC (and many DC-based sources) expose the formal rights statement in
        // metadata[] under a "Rights" label, not the top-level v2 license/rights
        // field — fall back to it. The human-readable permission line is the
        // top-level `attribution`.
        iiif_rights: manifest.rights
          || (manifest.metadata && (manifest.metadata.Rights || manifest.metadata['Rights URI']))
          || null,
        iiif_attribution: manifest.attribution || null,
        iiif_canvas_count: canvasCount
      };
      // FR2.1: record where UBC served the item from, so "Check repository"
      // can tell when it moves (utils/worker-iiif-check.js).
      if (found.repository) {
        metadata.iiif_repository = found.repository;
        metadata.iiif_repository_checked_at = new Date().toISOString();
      }
      if (imageUrls.length > 1) {
        metadata.additional_pages = imageUrls.slice(1);
      }

      const title = ref.title || manifest.label || `IIIF item ${ref.itemId}`;
      const docId = await documentsAsync.create({
        title,
        date_created: null,
        description: manifest.description || null,
        image_path: imageUrls[0],
        metadata
      });
      await documentCollectionsAsync.add(docId, source.collection_id);

      if (fullText) {
        await transcriptsAsync.create({
          document_id: docId,
          content: fullText,
          transcriber: 'UBC Open Collections FullText',
          is_best: 1,
          notes: 'Imported human transcription (UBC Open Collections FullText)'
        });
      }

      // The ledger stores the URL of the repository that answered.
      await iiifSourcesAsync.recordImportedManifest(source.id, found.manifestUrl, docId);
      imported += 1;
      await iiifSourcesAsync.updateProgress(source.id, {
        manifests_imported: imported,
        manifests_total: seen,
        items_skipped: skipped,
        cursor: ref.offset != null ? String(ref.offset) : undefined
      });
      await log(`Imported ${ref.itemId} → document ${docId} (${canvasCount} page(s)${repository ? `, ${REPOSITORY_LABELS[repository]}` : ''}${fullText ? ', +FullText' : ''})`);

      if (config.iiif.crawlDelayMs) await sleep(config.iiif.crawlDelayMs);
    }

    // Record the total seen even when this run imported nothing new (a re-sync
    // that skips everything via the ledger), so the UI denominator is correct.
    await iiifSourcesAsync.updateProgress(source.id, { manifests_total: seen, items_skipped: skipped });

    // FR4.2: items were listed but none was imported or already present, so
    // every one was skipped. That is a failure, not an empty success (the
    // `truthd` case). An empty collection still ends done with 0 of 0.
    if (seenThisRun > 0 && imported === 0 && presentThisRun === 0) {
      const message = sawServerError ? NO_ITEMS_ANSWERED_OUTAGE : NO_ITEMS_ANSWERED;
      await log(`IIIF sync failed: ${message} (${skipped} item(s) skipped)`);
      await iiifSourcesAsync.markFailed(source.id, message);
      return;
    }

    await iiifSourcesAsync.markDone(source.id);
    if (skipped > 0) await log(`${skipped} item(s) skipped (unavailable at UBC)`);
    await log(`IIIF sync complete: ${imported} of ${seen} manifest(s) imported`);
  } catch (err) {
    if (!source) {
      console.error('[worker-iiif] cycle error before claim:', describeError(err));
      return;
    }
    // Transient (5xx/timeout/429) → requeue and resume from cursor next tick,
    // up to IIIF_MAX_TRANSIENT_REQUEUES in a row with no import between them
    // (FR6.2). Permanent → fail (admin re-triggers a resync; no auto-retry per
    // project rule). The ledger keeps either path idempotent.
    if (isTransientError(err)) {
      const requeues = await iiifSourcesAsync.requeueForRetry(source.id, err.message);
      if (requeues >= IIIF_MAX_TRANSIENT_REQUEUES) {
        const message = `Stopped after ${requeues} transient retries in a row with no item imported. Last error: ${err.message}`;
        await iiifSourcesAsync.appendLog(source.id, `Fatal error: ${message}`);
        await iiifSourcesAsync.markFailed(source.id, message);
      } else {
        await iiifSourcesAsync.appendLog(source.id, `Transient error, requeued (${requeues} of ${IIIF_MAX_TRANSIENT_REQUEUES}): ${err.message}`);
      }
    } else {
      await iiifSourcesAsync.appendLog(source.id, `Fatal error: ${err.message}`);
      await iiifSourcesAsync.markFailed(source.id, err.message);
    }
  }
}

module.exports = {
  runIiifSyncCycle,
  IIIF_MAX_TRANSIENT_REQUEUES,
  NO_ITEMS_ANSWERED,
  NO_ITEMS_ANSWERED_OUTAGE
};
