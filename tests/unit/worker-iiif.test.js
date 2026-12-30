'use strict';
process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret-for-jest-only-32ch';
process.env.DISABLE_BACKGROUND_WORKER = '1';
process.env.DATABASE_DRIVER = 'sqljs';
process.env.STORAGE_DRIVER = 'local';
// The UBC repository-move tests below build every URL on a stub origin
// (FR1.5, NFR4) and run without the crawl delay.
process.env.UBC_OC_IMAGE_BASE = 'https://iiif.test';
process.env.IIIF_CRAWL_DELAY_MS = '0';

// feat/iiif-ingestion Phase 1d — the IIIF sync worker turns an enumerated
// source into one pure-reference document per manifest (canvases = pages), with
// UBC FullText written as the is_best transcript. Downstream LLM transcription
// is a SEPARATE admin-triggered step (the batch-capable button), so this worker
// never enqueues transcription. See plan "Locked decision (2026-07-15b)".

let db;
let runIiifSyncCycle;

// A fake adapter standing in for utils/iiif/sources/ubc-oc.js. Two items: a
// 2-canvas letter with FullText, and a 1-canvas letter without.
function makeFakeAdapter() {
  return {
    async *enumerateManifestRefs() {
      yield { manifestUrl: 'https://iiif.test/m/A/manifest', itemId: '1.0001', title: 'Letter A', fullText: null, offset: 0 };
      yield { manifestUrl: 'https://iiif.test/m/B/manifest', itemId: '1.0002', title: null, fullText: null, offset: 0 };
    },
    buildItemImageUrl(coll, itemId, canvasIndex, size) {
      const dashed = String(itemId).replace(/\./g, '-');
      return `https://iiif.test/image/cdm.${coll}.${dashed}.${String(canvasIndex).padStart(4, '0')}/full/${size}/0/default.jpg`;
    },
    buildItemImageServiceBase(coll, itemId, canvasIndex) {
      const dashed = String(itemId).replace(/\./g, '-');
      return `https://iiif.test/image/cdm.${coll}.${dashed}.${String(canvasIndex).padStart(4, '0')}`;
    },
    async fetchItemFullText(source, itemId) {
      return itemId === '1.0001' ? 'Dear friend,\nyours truly.' : null;
    }
  };
}

// Fake manifest fetch: item A has 2 canvases, item B has 1.
async function fakeFetchJson(url) {
  const canvasCount = url.includes('/A/') ? 2 : 1;
  return {
    '@context': 'http://iiif.io/api/presentation/2/context.json',
    '@id': url,
    label: url.includes('/A/') ? 'Manifest A' : 'Manifest B',
    // UBC exposes formal rights in metadata[] under label "Rights"; the human-
    // readable permission line is the top-level v2 `attribution`.
    attribution: 'Images provided for research and reference use only.',
    metadata: [
      { label: 'Rights', value: 'Research and reference use only; permission required to publish.' },
      { label: 'Creator', value: 'J.A. McCrea' }
    ],
    sequences: [{
      canvases: Array.from({ length: canvasCount }, (_, i) => ({
        '@id': `${url}/canvas/${i}`,
        images: [{ resource: { service: { '@id': `https://broken.ubc/service.${i}.0000` } } }]
      }))
    }]
  };
}

async function createQueuedSource() {
  return await db.iiifSourcesAsync.create({
    collection_id: 1,
    source_type: 'ubc_oc',
    search_base_url: 'https://oc-index.test',
    collection_identifier: 'royalfisk',
    image_size: '2000,'
  });
}

beforeAll(async () => {
  jest.resetModules();
  db = require('../../database/db');
  await db.initializeSchema({ runStaleJobRecovery: false });
  await db.runAsync(`INSERT INTO collections (id, name) VALUES (1, 'Test Coll')`);
  ({ runIiifSyncCycle } = require('../../utils/worker-iiif'));
}, 60_000);

describe('runIiifSyncCycle', () => {
  it('imports one pure-reference document per manifest, with derived image URLs', async () => {
    const sourceId = await createQueuedSource();
    await runIiifSyncCycle({
      adapters: { ubc_oc: makeFakeAdapter() },
      fetchJson: fakeFetchJson
    });

    const source = await db.iiifSourcesAsync.getById(sourceId);
    expect(source.status).toBe('done');
    expect(source.manifests_imported).toBe(2);
    // Finding 1: manifests_total reflects the number of manifests seen during
    // the crawl (so the admin UI shows "2 of 2", not "2 of 0").
    expect(source.manifests_total).toBe(2);

    const docs = await db.allAsync(`SELECT * FROM documents ORDER BY id ASC`);
    expect(docs.length).toBe(2);

    const docA = docs[0];
    // image_path is a remote IIIF derivative — NEVER a /uploads path (pure reference).
    expect(docA.image_path).toBe('https://iiif.test/image/cdm.royalfisk.1-0001.0000/full/2000,/0/default.jpg');
    const metaA = JSON.parse(docA.metadata);
    expect(metaA.document_type).toBe('letter');
    expect(metaA.iiif_source_id).toBe(sourceId);
    expect(metaA.iiif_canvas_count).toBe(2);
    // second canvas → additional_pages
    expect(metaA.additional_pages).toEqual(['https://iiif.test/image/cdm.royalfisk.1-0001.0001/full/2000,/0/default.jpg']);
    // Finding 2: rights captured from manifest metadata[] "Rights"; attribution
    // from the top-level v2 field.
    expect(metaA.iiif_rights).toBe('Research and reference use only; permission required to publish.');
    expect(metaA.iiif_attribution).toBe('Images provided for research and reference use only.');

    const metaB = JSON.parse(docs[1].metadata);
    expect(metaB.iiif_canvas_count).toBe(1);
    expect(metaB.additional_pages).toBeUndefined(); // single-page → no additional_pages key
  });

  it('links each document to the source collection', async () => {
    const rows = await db.allAsync(`SELECT DISTINCT collection_id FROM document_collections`);
    expect(rows.map((r) => r.collection_id)).toEqual([1]);
  });

  it('writes UBC FullText as an is_best transcript only when present', async () => {
    const docs = await db.allAsync(`SELECT * FROM documents ORDER BY id ASC`);
    const tA = await db.allAsync(`SELECT * FROM transcripts WHERE document_id = ?`, [docs[0].id]);
    expect(tA.length).toBe(1);
    expect(tA[0].is_best).toBe(1);
    expect(tA[0].content).toMatch(/Dear friend/);

    const tB = await db.allAsync(`SELECT * FROM transcripts WHERE document_id = ?`, [docs[1].id]);
    expect(tB.length).toBe(0); // no FullText → no transcript
  });

  it('never enqueues an LLM transcription job (that is the separate button)', async () => {
    const jobs = await db.allAsync(`SELECT COUNT(*) AS n FROM transcription_jobs`);
    expect(jobs[0].n).toBe(0);
  });

  it('re-sync is idempotent: the ledger prevents duplicate documents', async () => {
    const sourceId = await db.iiifSourcesAsync.resync(
      (await db.allAsync(`SELECT id FROM iiif_sources ORDER BY id ASC LIMIT 1`))[0].id
    ) && (await db.allAsync(`SELECT id FROM iiif_sources ORDER BY id ASC LIMIT 1`))[0].id;

    await runIiifSyncCycle({
      adapters: { ubc_oc: makeFakeAdapter() },
      fetchJson: fakeFetchJson
    });

    const docs = await db.allAsync(`SELECT COUNT(*) AS n FROM documents`);
    expect(docs[0].n).toBe(2); // still 2 — no duplicates
    const src = await db.iiifSourcesAsync.getById(sourceId);
    expect(src.status).toBe('done');
    // Even though the re-sync imports 0 NEW manifests, it still records the
    // total seen (2) — the final progress update covers the no-new-import path.
    expect(src.manifests_total).toBe(2);
  });

  it('requeues (not fails) the source on a transient fetch error', async () => {
    await db.runAsync('DELETE FROM iiif_sources'); // isolate: only one queued source
    const sourceId = await db.iiifSourcesAsync.create({
      collection_id: 1, source_type: 'ubc_oc', collection_identifier: 'royalfisk'
    });
    await runIiifSyncCycle({
      adapters: { ubc_oc: makeFakeAdapter() },
      fetchJson: async () => { throw new Error('IIIF_JSON_FETCH_FAILED: 503 upstream'); }
    });
    const src = await db.iiifSourcesAsync.getById(sourceId);
    expect(src.status).toBe('queued'); // resumable, not failed
    expect(src.error).toMatch(/503/);
  });

  it('fails the source on a permanent error (unknown source_type)', async () => {
    await db.runAsync('DELETE FROM iiif_sources'); // isolate: only one queued source
    const sourceId = await db.iiifSourcesAsync.create({
      collection_id: 1, source_type: 'not_a_real_adapter', collection_identifier: 'x'
    });
    await runIiifSyncCycle({ adapters: {}, fetchJson: fakeFetchJson });
    const src = await db.iiifSourcesAsync.getById(sourceId);
    expect(src.status).toBe('failed');
    expect(src.error).toMatch(/Unknown IIIF source_type/);
  });
});

// UBC repository move (intent 261221-ubc-dams-migration). These run the REAL
// UBC adapter (utils/iiif/sources/ubc-oc.js) with its Research API page and
// detail fetchers injected, and a status-aware IIIF stub in place of
// fetchIiifJson, so no test contacts UBC (NFR4). The stub throws errors that
// carry `status` and `transient`, as utils/iiif/client.js does (R-01).
describe('runIiifSyncCycle: UBC repository move (regressions)', () => {
  const BASE = 'https://iiif.test';
  const TRANSIENT = [408, 429, 502, 503, 504, 529];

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
          images: [{ resource: { service: { '@id': `${BASE}/broken.${i}.0000` } } }]
        }))
      }]
    };
  }

  // items: { '<itemId>': { dams: <status>, cdm: <status>, canvases: n } }
  function makeStub(items) {
    const calls = [];
    const fetchJson = jest.fn(async (url) => {
      calls.push(url);
      const m = /\/presentation\/(dams|cdm)\.([^.]+)\.(.+)\.0000\/manifest$/.exec(url);
      if (!m) throw statusError(404, url);
      const itemId = m[3].replace(/-/g, '.');
      const spec = items[itemId];
      const status = spec ? spec[m[1]] : 404;
      if (status !== 200) throw statusError(status, url);
      return manifestDoc(url, spec.canvases || 1);
    });
    return { fetchJson, calls };
  }

  function adapterDeps(itemIds) {
    return {
      fetchPage: jest.fn(async (_source, offset) => (
        offset === 0 ? { data: itemIds.map((id) => ({ _id: id, Title: `Item ${id}` })) } : { data: [] }
      )),
      fetchDetail: jest.fn(async () => ({ data: {} }))
    };
  }

  async function createSource() {
    return await db.iiifSourcesAsync.create({
      collection_id: 1,
      source_type: 'ubc_oc',
      collection_identifier: 'royalfisk',
      image_size: '2000,'
    });
  }

  async function docs() {
    return (await db.allAsync('SELECT * FROM documents ORDER BY id ASC'))
      .map((d) => ({ ...d, meta: JSON.parse(d.metadata) }));
  }

  beforeEach(async () => {
    await db.runAsync('DELETE FROM transcripts');
    await db.runAsync('DELETE FROM document_collections');
    await db.runAsync('DELETE FROM documents');
    await db.runAsync('DELETE FROM iiif_imported_manifests');
    await db.runAsync('DELETE FROM iiif_sources');
  });

  it('cdm. 500 / dams. 200: imports from DSpace with dams. URLs in all four fields (FR1.1, FR1.4, FR2.1)', async () => {
    const sourceId = await createSource();
    const { fetchJson } = makeStub({ '1.0040134': { dams: 200, cdm: 500, canvases: 3 } });
    await runIiifSyncCycle({ fetchJson, adapterDeps: adapterDeps(['1.0040134']) });

    const src = await db.iiifSourcesAsync.getById(sourceId);
    expect(src.status).toBe('done');
    const [doc] = await docs();
    expect(doc.image_path).toBe(`${BASE}/image/dams.royalfisk.1-0040134.0000/full/2000,/0/default.jpg`);
    expect(doc.meta.additional_pages).toEqual([
      `${BASE}/image/dams.royalfisk.1-0040134.0001/full/2000,/0/default.jpg`,
      `${BASE}/image/dams.royalfisk.1-0040134.0002/full/2000,/0/default.jpg`
    ]);
    expect(doc.meta.iiif_manifest_url).toBe(`${BASE}/presentation/dams.royalfisk.1-0040134.0000/manifest`);
    expect(doc.meta.iiif_image_service).toBe(`${BASE}/image/dams.royalfisk.1-0040134.0000`);
    expect(doc.meta.iiif_repository).toBe('dams');
    expect(doc.meta.iiif_repository_checked_at).toEqual(expect.any(String));
    expect(doc.meta.iiif_item_id).toBe('1.0040134');

    const ledger = await db.allAsync('SELECT manifest_id FROM iiif_imported_manifests WHERE source_id = ?', [sourceId]);
    expect(ledger.map((r) => r.manifest_id)).toEqual([`${BASE}/presentation/dams.royalfisk.1-0040134.0000/manifest`]);
  });

  it('dams. 404 / cdm. 200: imports from CONTENTdm with cdm. URLs (FR1.1)', async () => {
    await createSource();
    const { fetchJson } = makeStub({ '1.0040134': { dams: 404, cdm: 200, canvases: 1 } });
    await runIiifSyncCycle({ fetchJson, adapterDeps: adapterDeps(['1.0040134']) });

    const [doc] = await docs();
    expect(doc.image_path).toBe(`${BASE}/image/cdm.royalfisk.1-0040134.0000/full/2000,/0/default.jpg`);
    expect(doc.meta.iiif_manifest_url).toBe(`${BASE}/presentation/cdm.royalfisk.1-0040134.0000/manifest`);
    expect(doc.meta.iiif_image_service).toBe(`${BASE}/image/cdm.royalfisk.1-0040134.0000`);
    expect(doc.meta.iiif_repository).toBe('cdm');
    expect(doc.meta.additional_pages).toBeUndefined();
  });

  it('an item already in the ledger under cdm. is not imported again when dams. answers (FR3.1, FR3.2)', async () => {
    const sourceId = await createSource();
    await db.iiifSourcesAsync.recordImportedManifest(
      sourceId, `${BASE}/presentation/cdm.royalfisk.1-0040134.0000/manifest`, 4242
    );
    const { fetchJson } = makeStub({ '1.0040134': { dams: 200, cdm: 500, canvases: 3 } });
    await runIiifSyncCycle({ fetchJson, adapterDeps: adapterDeps(['1.0040134']) });

    expect(await docs()).toHaveLength(0);
    expect(fetchJson).not.toHaveBeenCalled(); // the ledger check comes before any request
    const src = await db.iiifSourcesAsync.getById(sourceId);
    expect(src.status).toBe('done');
  });

  it('one unavailable item among three is skipped; the others import and the sync ends done (FR4.1, FR4.2)', async () => {
    const sourceId = await createSource();
    const { fetchJson } = makeStub({
      '1.0000001': { dams: 200, cdm: 500, canvases: 1 },
      '1.0000002': { dams: 404, cdm: 500, canvases: 1 },
      '1.0000003': { dams: 404, cdm: 200, canvases: 1 }
    });
    await runIiifSyncCycle({ fetchJson, adapterDeps: adapterDeps(['1.0000001', '1.0000002', '1.0000003']) });

    const src = await db.iiifSourcesAsync.getById(sourceId);
    expect(src.status).toBe('done');
    expect(src.items_skipped).toBe(1);
    expect(src.manifests_total).toBe(3);
    expect((await docs()).map((d) => d.meta.iiif_item_id)).toEqual(['1.0000001', '1.0000003']);

    const ledger = await db.allAsync('SELECT manifest_id FROM iiif_imported_manifests WHERE source_id = ?', [sourceId]);
    expect(ledger).toHaveLength(2);
    expect(ledger.some((r) => r.manifest_id.includes('1-0000002'))).toBe(false);
    expect(src.log).toMatch(/royalfisk 1\.0000002/);
    expect(src.log).toMatch(/1 item\(s\) skipped \(unavailable at UBC\)/);
  });

  it('every item unavailable with 404s: fails with "No items answered under DSpace or CONTENTdm" (FR4.2)', async () => {
    const sourceId = await createSource();
    const { fetchJson } = makeStub({
      '1.0000001': { dams: 404, cdm: 404 },
      '1.0000002': { dams: 404, cdm: 404 }
    });
    await runIiifSyncCycle({ fetchJson, adapterDeps: adapterDeps(['1.0000001', '1.0000002']) });

    const src = await db.iiifSourcesAsync.getById(sourceId);
    expect(src.status).toBe('failed');
    expect(src.error).toBe('No items answered under DSpace or CONTENTdm');
    expect(src.items_skipped).toBe(2);
  });

  it('every item unavailable with 500s: fails with the outage wording (R-06)', async () => {
    const sourceId = await createSource();
    const { fetchJson } = makeStub({
      '1.0000001': { dams: 500, cdm: 500 },
      '1.0000002': { dams: 404, cdm: 500 }
    });
    await runIiifSyncCycle({ fetchJson, adapterDeps: adapterDeps(['1.0000001', '1.0000002']) });

    const src = await db.iiifSourcesAsync.getById(sourceId);
    expect(src.status).toBe('failed');
    expect(src.error).toBe(
      'No items answered under DSpace or CONTENTdm; UBC returned server errors, so it may be having an outage. Re-sync later.'
    );
  });

  it('five transient requeues in a row with no import fail the source, naming the last error (FR6.2)', async () => {
    const sourceId = await createSource();
    const { fetchJson } = makeStub({ '1.0000001': { dams: 503, cdm: 503 } });
    const deps = { fetchJson, adapterDeps: adapterDeps(['1.0000001']) };

    for (let run = 1; run <= 4; run++) {
      await runIiifSyncCycle(deps);
      const src = await db.iiifSourcesAsync.getById(sourceId);
      expect(src.status).toBe('queued');
      expect(src.transient_requeues).toBe(run);
    }
    await runIiifSyncCycle(deps);
    const src = await db.iiifSourcesAsync.getById(sourceId);
    expect(src.status).toBe('failed');
    expect(src.error).toMatch(/5 transient retries/);
    expect(src.error).toMatch(/IIIF_JSON_FETCH_FAILED: 503 fetching .*dams\.royalfisk\.1-0000001/);
  });
});
