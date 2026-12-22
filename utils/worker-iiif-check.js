'use strict';

const config = require('../config');
const { MAX_RETRIES, isTransientError, sleep } = require('./worker-runtime');
const { describeError } = require('./error-detail');
const ubcOc = require('./iiif/sources/ubc-oc');

// "Check repository" job for one IIIF source (intent 261221-ubc-dams-migration,
// FR5). UBC moves collections from CONTENTdm (`cdm.`) to DSpace (`dams.`); a
// document imported before the move keeps URLs that now answer 500, in the
// image proxy and in transcription alike. This job asks UBC, for every
// document the source imported, which repository serves its item now, and
// repairs the stored URLs of a document whose item has moved.
//
// - Started only by the admin POST (routes/admin-collections.js;
//   docs/development-principles.md "Corpus mutations require an explicit admin
//   trigger"). Claimed by tickIiifCheckJobs (utils/worker.js) under its own
//   busy flag (docs/background-jobs.md "Adding a New Worker Task").
// - Walks the source's ledger rows in document_id order and saves the last
//   finished document_id (check_cursor) and the counts after each document, so
//   a restart resumes after it (R-03). Repeating a document is safe.
// - Each document costs at most two manifest requests (NFR2), each tried up to
//   MAX_RETRIES times on a transient failure, with the crawl delay between
//   tries and between documents. After that the document is "not checked".
// - Repair is a prefix swap in place, `cdm.` ↔ `dams.` in the item's own id
//   segment; the page list is never rebuilt. It happens only when all four URL
//   fields have the expected shape for the stored repository, item key and
//   origin, and the answering manifest has as many canvases as the document
//   has pages. Otherwise the document is left unchanged and counted "needs
//   review" (R-04). The write itself is one compare-and-swap UPDATE
//   (documentsAsync.repairIiifRepository, NFR1).
// - A document UBC no longer serves is never changed (NFR1); it is counted and
//   its item key logged.
//
// `deps` are injectable for testing: { db, fetchJson }.

const BATCH_SIZE = 100;
const HEARTBEAT_INTERVAL_MS = 20000;
// R-07: the log lists at most this many moved and unavailable item keys, then
// one "…and N more" line per list.
const LOG_KEY_CAP = 50;

const REPOSITORY_LABELS = { dams: 'DSpace', cdm: 'CONTENTdm' };
const COUNT_FOR_REPOSITORY = { dams: 'dspace', cdm: 'contentdm' };

function emptyCounts() {
  return { dspace: 0, contentdm: 0, moved_repaired: 0, unavailable: 0, not_checked: 0, needs_review: 0 };
}

function parseCounts(json) {
  if (!json) return emptyCounts();
  try {
    const parsed = JSON.parse(json);
    return { ...emptyCounts(), ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch (_err) {
    return emptyCounts();
  }
}

function parseMetadata(text) {
  try {
    const meta = JSON.parse(text);
    return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : null;
  } catch (_err) {
    return null;
  }
}

function movedCount(counts) {
  return counts.moved_repaired + counts.needs_review;
}

// The document's item key and the repository it was stored under (FR2.2):
// iiif_repository when recorded, else the prefix in its stored manifest URL.
// A document with no iiif_item_id takes its item key from that URL; the
// dashed id needs no conversion, because the URL builders only replace dots.
function describeDocument(row, source) {
  const meta = parseMetadata(row.metadata);
  if (!meta) return { reason: 'its metadata is not valid JSON' };
  const fromUrl = ubcOc.parseManifestUrl(meta.iiif_manifest_url);
  const itemId = meta.iiif_item_id || (fromUrl && fromUrl.dashedItemId) || null;
  if (!itemId) return { reason: 'it has no item id and its manifest URL does not parse' };
  const collection = meta.iiif_collection_identifier
    || (fromUrl && fromUrl.collection)
    || source.collection_identifier;
  const stored = REPOSITORY_LABELS[meta.iiif_repository] ? meta.iiif_repository : (fromUrl && fromUrl.repository);
  if (!stored) return { reason: 'its stored repository cannot be read from its manifest URL' };
  return { meta, collection, itemId, stored };
}

// Work out the repaired URLs, or why the document is left for review (R-04).
function planRepair(row, doc, answer) {
  const { meta, collection, itemId, stored } = doc;
  const pages = Array.isArray(meta.additional_pages) ? meta.additional_pages : [];

  const canvasCount = answer.manifest.canvases.length;
  if (canvasCount !== 1 + pages.length) {
    return { review: `UBC lists ${canvasCount} page(s) and the document has ${1 + pages.length}` };
  }

  // Swap the repository prefix in one page URL, keeping everything after the
  // image id (size, rotation, quality) as stored. null when the URL is not
  // the shape the importer wrote for the stored repository, item and origin.
  const swapPage = (url, page) => {
    const from = ubcOc.buildItemImageServiceBase(collection, itemId, page, stored);
    if (typeof url !== 'string' || !url.startsWith(`${from}/`)) return null;
    return ubcOc.buildItemImageServiceBase(collection, itemId, page, answer.repository) + url.slice(from.length);
  };

  const imagePath = swapPage(row.image_path, 0);
  const additionalPages = pages.map((url, i) => swapPage(url, i + 1));
  const shapeOk = imagePath
    && additionalPages.every(Boolean)
    && meta.iiif_manifest_url === ubcOc.itemIdToManifestUrl(collection, itemId, stored)
    && meta.iiif_image_service === ubcOc.buildItemImageServiceBase(collection, itemId, 0, stored);
  if (!shapeOk) return { review: 'its stored URLs have been edited' };

  return {
    next: {
      image_path: imagePath,
      additional_pages: Array.isArray(meta.additional_pages) ? additionalPages : undefined,
      iiif_manifest_url: answer.manifestUrl,
      iiif_image_service: ubcOc.buildItemImageServiceBase(collection, itemId, 0, answer.repository),
      iiif_repository: answer.repository,
      iiif_repository_checked_at: new Date().toISOString()
    }
  };
}

async function runIiifCheckCycle(deps = {}) {
  const { iiifSourcesAsync, documentsAsync } = deps.db || require('../database/db');
  const fetchJson = deps.fetchJson; // undefined → probeItem's real IIIF client

  let source = null;
  try {
    source = await iiifSourcesAsync.claimNextCheck();
    if (!source) return;

    const log = (line) => iiifSourcesAsync.appendLog(source.id, line);
    const counts = parseCounts(source.check_counts_json);
    let cursor = Number(source.check_cursor) || 0;
    let lastHeartbeat = Date.now();

    const heartbeatIfDue = async () => {
      if (Date.now() - lastHeartbeat > HEARTBEAT_INTERVAL_MS) {
        await iiifSourcesAsync.updateCheckHeartbeat(source.id);
        lastHeartbeat = Date.now();
      }
    };

    // Up to MAX_RETRIES tries on a transient failure, with the crawl delay
    // between them. probeItem throws only transient errors.
    const probe = async (collection, itemId) => {
      let lastErr = null;
      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        await heartbeatIfDue();
        try {
          return await ubcOc.probeItem(collection, itemId, { fetchJson });
        } catch (err) {
          lastErr = err;
          if (!isTransientError(err)) break;
          if (attempt < MAX_RETRIES && config.iiif.crawlDelayMs) await sleep(config.iiif.crawlDelayMs);
        }
      }
      return { notChecked: true, error: lastErr };
    };

    const checkDocument = async (row) => {
      if (row.doc_id == null) {
        await log(`Skipped document ${row.document_id}: it was deleted (its import record remains)`);
        return;
      }
      const doc = describeDocument(row, source);
      if (!doc.meta) {
        counts.not_checked += 1;
        await log(`Not checked: document ${row.doc_id}, because ${doc.reason}`);
        return;
      }

      const key = `${doc.collection} ${doc.meta.iiif_item_id || doc.itemId}`;
      const answer = await probe(doc.collection, doc.itemId);

      if (answer.notChecked) {
        counts.not_checked += 1;
        await log(`Not checked: ${key} (document ${row.doc_id}) after ${MAX_RETRIES} tries: ${answer.error ? answer.error.message : 'unknown error'}`);
      } else if (answer.unavailable) {
        counts.unavailable += 1;
        if (counts.unavailable <= LOG_KEY_CAP) {
          await log(`Unavailable: ${key} (document ${row.doc_id}) answers under neither DSpace nor CONTENTdm; left unchanged`);
        }
      } else if (answer.repository === doc.stored) {
        counts[COUNT_FOR_REPOSITORY[answer.repository]] += 1;
      } else {
        const plan = planRepair(row, doc, answer);
        const from = REPOSITORY_LABELS[doc.stored];
        const to = REPOSITORY_LABELS[answer.repository];
        let outcome;
        if (plan.review) {
          counts.needs_review += 1;
          outcome = `needs review, ${plan.review}`;
        } else if (await documentsAsync.repairIiifRepository(
          row.doc_id,
          { image_path: row.image_path, additional_pages_raw: row.additional_pages_raw },
          plan.next
        )) {
          counts.moved_repaired += 1;
          outcome = 'repaired';
        } else {
          counts.needs_review += 1;
          outcome = 'needs review, it changed during the check';
        }
        if (movedCount(counts) <= LOG_KEY_CAP) {
          await log(`Moved: ${key} (document ${row.doc_id}) ${from} → ${to}, ${outcome}`);
        }
      }

      if (config.iiif.crawlDelayMs) await sleep(config.iiif.crawlDelayMs);
    };

    await log(cursor
      ? `Resuming repository check after document ${cursor}`
      : `Starting repository check (source ${source.id}, collection ${source.collection_id})`);

    for (;;) {
      const rows = await iiifSourcesAsync.listImportedDocumentsAfter(source.id, cursor, BATCH_SIZE);
      if (rows.length === 0) break;
      for (const row of rows) {
        await checkDocument(row);
        cursor = Number(row.document_id);
        await iiifSourcesAsync.updateCheckProgress(source.id, { cursor, counts });
        lastHeartbeat = Date.now();
      }
    }

    if (movedCount(counts) > LOG_KEY_CAP) {
      await log(`…and ${movedCount(counts) - LOG_KEY_CAP} more moved item(s)`);
    }
    if (counts.unavailable > LOG_KEY_CAP) {
      await log(`…and ${counts.unavailable - LOG_KEY_CAP} more unavailable item(s)`);
    }
    await iiifSourcesAsync.markCheckDone(source.id, counts);
    await log(`Repository check complete: ${counts.dspace} in DSpace, ${counts.contentdm} in CONTENTdm, `
      + `${counts.moved_repaired} moved and repaired, ${counts.needs_review} need review, `
      + `${counts.unavailable} unavailable, ${counts.not_checked} not checked`);
  } catch (err) {
    if (!source) {
      console.error('[worker-iiif-check] cycle error before claim:', describeError(err));
      return;
    }
    // An unexpected error (a database failure, a bug) ends the check with
    // check_error set; the admin can start it again, which begins from the
    // first document (startCheck resets the cursor).
    await iiifSourcesAsync.appendLog(source.id, `Repository check failed: ${err.message}`);
    await iiifSourcesAsync.markCheckFailed(source.id, err.message);
  }
}

module.exports = { runIiifCheckCycle, LOG_KEY_CAP, emptyCounts };
