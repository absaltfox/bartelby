'use strict';
process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret-for-jest-only-32ch';
process.env.DISABLE_BACKGROUND_WORKER = '1';
process.env.DATABASE_DRIVER = 'sqljs';
process.env.STORAGE_DRIVER = 'local';
process.env.UBC_OC_IMAGE_BASE = 'https://iiif.test';
process.env.IIIF_CRAWL_DELAY_MS = '0';

// "Check repository" job (intent 261221-ubc-dams-migration; FR5.2-FR5.4,
// NFR1, R-03, R-04, R-07). Runs utils/worker-iiif-check.js against a real
// in-memory database and a status-aware IIIF stub injected as `fetchJson`,
// so no test contacts UBC (NFR4). The stub throws errors carrying `status`
// and `transient`, as utils/iiif/client.js does.

const BASE = 'https://iiif.test';
const TRANSIENT = [408, 429, 502, 503, 504, 529];

let db;
let ubc;
let runIiifCheckCycle;

function statusError(status, url) {
  const err = new Error(`IIIF_JSON_FETCH_FAILED: ${status} fetching ${url}`);
  err.status = status;
  err.transient = TRANSIENT.includes(status);
  return err;
}

function manifestDoc(url, canvases) {
  return {
    '@context': 'http://iiif.io/api/presentation/2/context.json',
    '@id': url,
    label: 'A letter',
    sequences: [{
      canvases: Array.from({ length: canvases }, (_, i) => ({
        '@id': `${url}/canvas/${i}`,
        images: [{ resource: { '@id': `${url}/img/${i}.jpg` } }]
      }))
    }]
  };
}

// items: { '<item id or dashed id>': { dams, cdm, canvases } }; onAnswer(url)
// runs just before a 200 is returned (used to simulate a concurrent edit).
function makeStub(items, { onAnswer } = {}) {
  return jest.fn(async (url) => {
    const m = /\/presentation\/(dams|cdm)\.([^.]+)\.(.+)\.0000\/manifest$/.exec(url);
    if (!m) throw statusError(404, url);
    const spec = items[m[3].replace(/-/g, '.')];
    const status = spec ? spec[m[1]] : 404;
    if (status !== 200) throw statusError(status, url);
    if (onAnswer) await onAnswer(url);
    return manifestDoc(url, spec.canvases || 1);
  });
}

async function createDoneSource() {
  const id = await db.iiifSourcesAsync.create({
    collection_id: 1, source_type: 'ubc_oc', collection_identifier: 'royalfisk', image_size: '2000,'
  });
  await db.runAsync(`UPDATE iiif_sources SET status = 'done' WHERE id = ?`, [id]);
  return id;
}

// A document as utils/worker-iiif.js wrote it before this change: no
// iiif_repository, so the stored repository comes from its manifest URL (FR2.2).
async function importDoc(sourceId, itemId, repository, pages, extraMeta = {}) {
  const urls = Array.from({ length: pages }, (_, i) => ubc.buildItemImageUrl('royalfisk', itemId, i, '2000,', repository));
  const manifestUrl = ubc.itemIdToManifestUrl('royalfisk', itemId, repository);
  const metadata = {
    document_type: 'letter',
    iiif_manifest_id: manifestUrl,
    iiif_manifest_url: manifestUrl,
    iiif_source_id: sourceId,
    iiif_source_type: 'ubc_oc',
    iiif_collection_identifier: 'royalfisk',
    iiif_item_id: itemId,
    iiif_image_service: ubc.buildItemImageServiceBase('royalfisk', itemId, 0, repository),
    iiif_canvas_count: pages,
    ...extraMeta
  };
  if (pages > 1) metadata.additional_pages = urls.slice(1);
  const id = await db.documentsAsync.create({
    title: `Letter ${itemId}`, date_created: null, description: null, image_path: urls[0], metadata
  });
  await db.documentCollectionsAsync.add(id, 1);
  await db.transcriptsAsync.create({
    document_id: id, content: 'Dear friend', transcriber: 'UBC Open Collections FullText', is_best: 1, notes: null
  });
  await db.iiifSourcesAsync.recordImportedManifest(sourceId, manifestUrl, id);
  return id;
}

async function getDoc(id) {
  const row = await db.getAsync('SELECT * FROM documents WHERE id = ?', [id]);
  return { ...row, meta: JSON.parse(row.metadata) };
}

async function runCheck(sourceId, fetchJson) {
  expect(await db.iiifSourcesAsync.startCheck(sourceId)).toBe(1);
  await runIiifCheckCycle({ fetchJson });
  const src = await db.iiifSourcesAsync.getById(sourceId);
  return { src, counts: src.check_counts_json ? JSON.parse(src.check_counts_json) : null };
}

beforeAll(async () => {
  jest.resetModules();
  db = require('../../database/db');
  await db.initializeSchema({ runStaleJobRecovery: false });
  await db.runAsync(`INSERT INTO collections (id, name) VALUES (1, 'Test Coll')`);
  ubc = require('../../utils/iiif/sources/ubc-oc');
  ({ runIiifCheckCycle } = require('../../utils/worker-iiif-check'));
}, 60_000);

beforeEach(async () => {
  await db.runAsync('DELETE FROM transcripts');
  await db.runAsync('DELETE FROM document_collections');
  await db.runAsync('DELETE FROM documents');
  await db.runAsync('DELETE FROM iiif_imported_manifests');
  await db.runAsync('DELETE FROM iiif_sources');
});

describe('runIiifCheckCycle', () => {
  it('repairs a moved cdm. document: all four URL fields swap to dams., nothing else changes (FR5.3, NFR1)', async () => {
    const sourceId = await createDoneSource();
    const docId = await importDoc(sourceId, '1.0040134', 'cdm', 3, { curator_note: 'keep me' });
    const before = await getDoc(docId);

    const { src, counts } = await runCheck(sourceId, makeStub({ '1.0040134': { dams: 200, cdm: 500, canvases: 3 } }));

    expect(src.check_status).toBe('done');
    expect(src.last_checked_at).toBeTruthy();
    expect(counts).toEqual({ dspace: 0, contentdm: 0, moved_repaired: 1, unavailable: 0, not_checked: 0, needs_review: 0 });

    const after = await getDoc(docId);
    expect(after.image_path).toBe(`${BASE}/image/dams.royalfisk.1-0040134.0000/full/2000,/0/default.jpg`);
    expect(after.meta.additional_pages).toEqual([
      `${BASE}/image/dams.royalfisk.1-0040134.0001/full/2000,/0/default.jpg`,
      `${BASE}/image/dams.royalfisk.1-0040134.0002/full/2000,/0/default.jpg`
    ]);
    expect(after.meta.iiif_manifest_url).toBe(`${BASE}/presentation/dams.royalfisk.1-0040134.0000/manifest`);
    expect(after.meta.iiif_image_service).toBe(`${BASE}/image/dams.royalfisk.1-0040134.0000`);
    expect(after.meta.iiif_repository).toBe('dams');
    expect(after.meta.iiif_repository_checked_at).toEqual(expect.any(String));

    // Everything else is unchanged.
    expect(after.id).toBe(before.id);
    expect(after.title).toBe(before.title);
    expect(after.meta.curator_note).toBe('keep me');
    expect(after.meta.iiif_item_id).toBe('1.0040134');
    expect(after.meta.iiif_manifest_id).toBe(before.meta.iiif_manifest_id);
    const transcripts = await db.allAsync('SELECT content FROM transcripts WHERE document_id = ?', [docId]);
    expect(transcripts.map((t) => t.content)).toEqual(['Dear friend']);
    const links = await db.allAsync('SELECT collection_id FROM document_collections WHERE document_id = ?', [docId]);
    expect(links.map((l) => l.collection_id)).toEqual([1]);

    // document_page_urls follows through its trigger.
    const pageUrls = await db.allAsync('SELECT url FROM document_page_urls WHERE document_id = ? ORDER BY url', [docId]);
    expect(pageUrls.map((r) => r.url)).toEqual(after.meta.additional_pages);

    expect(src.log).toMatch(/Moved: royalfisk 1\.0040134 \(document \d+\) CONTENTdm → DSpace, repaired/);
  });

  it('counts documents still where they were stored, by repository', async () => {
    const sourceId = await createDoneSource();
    await importDoc(sourceId, '1.0000001', 'dams', 1);
    await importDoc(sourceId, '1.0000002', 'cdm', 1);
    const { counts } = await runCheck(sourceId, makeStub({
      '1.0000001': { dams: 200, cdm: 500 },
      '1.0000002': { dams: 404, cdm: 200 }
    }));
    expect(counts).toMatchObject({ dspace: 1, contentdm: 1, moved_repaired: 0, needs_review: 0 });
  });

  it('leaves an unavailable document unchanged and counts it (FR5.2, NFR1)', async () => {
    const sourceId = await createDoneSource();
    const docId = await importDoc(sourceId, '1.0000002', 'cdm', 2);
    const before = await getDoc(docId);

    const { src, counts } = await runCheck(sourceId, makeStub({ '1.0000002': { dams: 404, cdm: 500 } }));

    expect(counts.unavailable).toBe(1);
    const after = await getDoc(docId);
    expect(after.image_path).toBe(before.image_path);
    expect(after.metadata).toBe(before.metadata);
    expect(src.log).toMatch(/Unavailable: royalfisk 1\.0000002/);
  });

  it('does not repair a document whose image_path a curator edited; counts it needs review (R-04)', async () => {
    const sourceId = await createDoneSource();
    const docId = await importDoc(sourceId, '1.0040134', 'cdm', 1);
    await db.runAsync(`UPDATE documents SET image_path = 'https://elsewhere.test/scan.jpg' WHERE id = ?`, [docId]);
    const before = await getDoc(docId);

    const { src, counts } = await runCheck(sourceId, makeStub({ '1.0040134': { dams: 200, cdm: 500 } }));

    expect(counts).toMatchObject({ moved_repaired: 0, needs_review: 1 });
    expect((await getDoc(docId)).metadata).toBe(before.metadata);
    expect((await getDoc(docId)).image_path).toBe('https://elsewhere.test/scan.jpg');
    expect(src.log).toMatch(/needs review, its stored URLs have been edited/);
  });

  it('does not repair when UBC lists a different number of pages; counts it needs review (R-04)', async () => {
    const sourceId = await createDoneSource();
    const docId = await importDoc(sourceId, '1.0040134', 'cdm', 3);
    const before = await getDoc(docId);

    const { counts } = await runCheck(sourceId, makeStub({ '1.0040134': { dams: 200, cdm: 500, canvases: 2 } }));

    expect(counts).toMatchObject({ moved_repaired: 0, needs_review: 1 });
    const after = await getDoc(docId);
    expect(after.image_path).toBe(before.image_path);
    expect(after.metadata).toBe(before.metadata);
  });

  it('a concurrent edit between read and write changes no row and counts needs review (R-04, NFR1)', async () => {
    const sourceId = await createDoneSource();
    const docId = await importDoc(sourceId, '1.0040134', 'cdm', 2);
    const curatorPages = ['https://elsewhere.test/page-2.jpg'];

    const fetchJson = makeStub({ '1.0040134': { dams: 200, cdm: 500, canvases: 2 } }, {
      onAnswer: async () => {
        // A curator saves new pages after the check read the document.
        const doc = await getDoc(docId);
        await db.documentsAsync.update(docId, { metadata: { ...doc.meta, additional_pages: curatorPages } });
      }
    });
    const { counts, src } = await runCheck(sourceId, fetchJson);

    expect(counts).toMatchObject({ moved_repaired: 0, needs_review: 1 });
    const after = await getDoc(docId);
    expect(after.meta.additional_pages).toEqual(curatorPages);
    expect(after.image_path).toBe(`${BASE}/image/cdm.royalfisk.1-0040134.0000/full/2000,/0/default.jpg`);
    expect(after.meta.iiif_repository).toBeUndefined();
    expect(src.log).toMatch(/needs review, it changed during the check/);
  });

  it('resumes after check_cursor and finishes with the same counts (R-03)', async () => {
    const sourceId = await createDoneSource();
    const a = await importDoc(sourceId, '1.0000001', 'dams', 1);
    await importDoc(sourceId, '1.0000002', 'cdm', 1);
    await importDoc(sourceId, '1.0000003', 'cdm', 1);
    const items = {
      '1.0000001': { dams: 200, cdm: 500 },
      '1.0000002': { dams: 404, cdm: 200 },
      '1.0000003': { dams: 404, cdm: 404 }
    };

    const full = await runCheck(sourceId, makeStub(items));
    expect(full.counts).toEqual({ dspace: 1, contentdm: 1, moved_repaired: 0, unavailable: 1, not_checked: 0, needs_review: 0 });

    // A check stopped after document A: queued again with its cursor and the
    // counts saved so far, as initializeSchema() recovery leaves it.
    expect(await db.iiifSourcesAsync.startCheck(sourceId)).toBe(1);
    await db.runAsync(
      `UPDATE iiif_sources SET check_cursor = ?, check_counts_json = ? WHERE id = ?`,
      [a, JSON.stringify({ dspace: 1, contentdm: 0, moved_repaired: 0, unavailable: 0, not_checked: 0, needs_review: 0 }), sourceId]
    );
    const fetchJson = makeStub(items);
    await runIiifCheckCycle({ fetchJson });

    const src = await db.iiifSourcesAsync.getById(sourceId);
    expect(src.check_status).toBe('done');
    expect(JSON.parse(src.check_counts_json)).toEqual(full.counts);
    expect(fetchJson.mock.calls.some(([url]) => url.includes('1-0000001'))).toBe(false);
    expect(src.log).toMatch(new RegExp(`Resuming repository check after document ${a}`));
  });

  it('a transient failure on every try counts the document not checked after 3 attempts', async () => {
    const sourceId = await createDoneSource();
    const docId = await importDoc(sourceId, '1.0040134', 'cdm', 1);
    const before = await getDoc(docId);
    const fetchJson = makeStub({ '1.0040134': { dams: 503, cdm: 503 } });

    const { counts, src } = await runCheck(sourceId, fetchJson);

    expect(fetchJson).toHaveBeenCalledTimes(3);
    expect(counts).toMatchObject({ not_checked: 1, moved_repaired: 0, unavailable: 0 });
    expect(src.check_status).toBe('done');
    expect((await getDoc(docId)).metadata).toBe(before.metadata);
    expect(src.log).toMatch(/Not checked: royalfisk 1\.0040134 .*after 3 tries/);
  });

  it('reads the item key from the manifest URL when iiif_item_id is missing, and skips a deleted document', async () => {
    const sourceId = await createDoneSource();
    const docId = await importDoc(sourceId, '1.0040134', 'cdm', 1);
    const doc = await getDoc(docId);
    delete doc.meta.iiif_item_id;
    await db.documentsAsync.update(docId, { metadata: doc.meta });
    await db.iiifSourcesAsync.recordImportedManifest(sourceId, 'https://iiif.test/presentation/cdm.royalfisk.9-9.0000/manifest', 999999);

    const fetchJson = makeStub({ '1.0040134': { dams: 200, cdm: 500 } });
    const { counts, src } = await runCheck(sourceId, fetchJson);

    expect(fetchJson).toHaveBeenCalledWith(`${BASE}/presentation/dams.royalfisk.1-0040134.0000/manifest`, expect.anything());
    expect(counts).toMatchObject({ moved_repaired: 1, not_checked: 0 });
    expect((await getDoc(docId)).image_path).toBe(`${BASE}/image/dams.royalfisk.1-0040134.0000/full/2000,/0/default.jpg`);
    expect(src.log).toMatch(/Skipped document 999999: it was deleted/);
  });

  it('counts a document whose item key cannot be read as not checked', async () => {
    const sourceId = await createDoneSource();
    const docId = await importDoc(sourceId, '1.0040134', 'cdm', 1);
    const doc = await getDoc(docId);
    delete doc.meta.iiif_item_id;
    doc.meta.iiif_manifest_url = 'https://somewhere.test/not-a-ubc-manifest';
    await db.documentsAsync.update(docId, { metadata: doc.meta });

    const fetchJson = makeStub({});
    const { counts, src } = await runCheck(sourceId, fetchJson);

    expect(fetchJson).not.toHaveBeenCalled();
    expect(counts.not_checked).toBe(1);
    expect(src.log).toMatch(/Not checked: document \d+, because it has no item id/);
  });

  it('caps the log at 50 item keys per list, then one "…and N more" line (R-07)', async () => {
    const sourceId = await createDoneSource();
    for (let i = 1; i <= 53; i++) {
      await importDoc(sourceId, `1.${String(i).padStart(7, '0')}`, 'cdm', 1);
    }
    const { counts, src } = await runCheck(sourceId, makeStub({}));

    expect(counts.unavailable).toBe(53);
    // The hydrated job log joins entries as written (no separator added).
    expect(src.log.match(/Unavailable: royalfisk/g)).toHaveLength(50);
    expect(src.log).not.toMatch(/Unavailable: royalfisk 1\.0000051/);
    expect(src.log).toMatch(/…and 3 more unavailable item\(s\)/);
  }, 30_000);

  it('does nothing when no check is queued', async () => {
    const sourceId = await createDoneSource();
    await importDoc(sourceId, '1.0040134', 'cdm', 1);
    const fetchJson = makeStub({});
    await runIiifCheckCycle({ fetchJson });
    expect(fetchJson).not.toHaveBeenCalled();
    expect((await db.iiifSourcesAsync.getById(sourceId)).check_status).toBeNull();
  });
});
