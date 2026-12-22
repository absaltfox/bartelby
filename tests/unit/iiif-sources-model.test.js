'use strict';
process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret-for-jest-only-32ch';
process.env.DISABLE_BACKGROUND_WORKER = '1';
process.env.DATABASE_DRIVER = 'sqljs';
process.env.STORAGE_DRIVER = 'local';

// Covers the Phase 1c iiifSourcesAsync model (feat/iiif-ingestion). Mirrors the
// job-model claim/heartbeat/progress/log shape of importJobsAsync per
// docs/background-jobs.md, plus the iiif_imported_manifests idempotency ledger
// that makes a re-sync create zero duplicate documents.

let db;

beforeAll(async () => {
  jest.resetModules();
  db = require('../../database/db');
  await db.initializeSchema({ runStaleJobRecovery: false });
  await db.runAsync(`INSERT INTO collections (id, name) VALUES (1, 'Test Coll')`);
}, 60_000);

// v94 — UBC repository move (intent 261221-ubc-dams-migration). The sync's
// skip and retry counts and the repository check job's state live on
// iiif_sources; this fails on a database that is missing the migration
// (docs/db-migrations.md, team Testing Posture "Migrations").
describe('v94 iiif_sources columns', () => {
  it('adds the skip/retry counts and the check job columns', async () => {
    const cols = (await db.allAsync('PRAGMA table_info(iiif_sources)')).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining([
      'items_skipped', 'transient_requeues',
      'check_status', 'check_error', 'check_cursor', 'check_heartbeat_at',
      'check_started_at', 'last_checked_at', 'check_counts_json'
    ]));
    const idx = await db.allAsync(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_iiif_sources_check_status'`);
    expect(idx).toHaveLength(1);
  });

  it('defaults the counts to 0 on a new source', async () => {
    const id = await db.iiifSourcesAsync.create({ collection_id: 1, source_type: 'ubc_oc', collection_identifier: 'x' });
    const row = await db.iiifSourcesAsync.getById(id);
    expect(row.items_skipped).toBe(0);
    expect(row.transient_requeues).toBe(0);
    expect(row.check_status).toBeNull();
    await db.iiifSourcesAsync.delete(id);
  });
});

describe('iiifSourcesAsync model', () => {
  let sourceId;

  it('creates a queued source and lists it per collection', async () => {
    sourceId = await db.iiifSourcesAsync.create({
      collection_id: 1,
      source_type: 'ubc_oc',
      search_base_url: 'https://oc-index.library.ubc.ca',
      collection_identifier: 'royalfisk',
      query_json: { size: 10 },
      api_key: 'secret-key',
      label: 'Royal Fisk correspondence',
      image_size: '2000,',
      created_by: 7
    });
    expect(sourceId).toBeGreaterThan(0);

    const row = await db.iiifSourcesAsync.getById(sourceId);
    expect(row.status).toBe('queued');
    expect(row.collection_id).toBe(1);
    expect(row.source_type).toBe('ubc_oc');
    // query_json is JSON-stringified on create when passed an object.
    expect(row.query_json).toBe('{"size":10}');
    expect(row.created_by).toBe(7);

    const list = await db.iiifSourcesAsync.getByCollectionId(1);
    expect(list.map((s) => s.id)).toContain(sourceId);
    expect(await db.iiifSourcesAsync.getByCollectionId(999)).toEqual([]);
  });

  it('claimNextQueued flips to running exactly once', async () => {
    const claimed = await db.iiifSourcesAsync.claimNextQueued();
    expect(claimed.id).toBe(sourceId);
    expect(claimed.status).toBe('running');
    expect(claimed.started_at).toBeTruthy();
    expect(claimed.last_heartbeat_at).toBeTruthy();
    expect(await db.iiifSourcesAsync.claimNextQueued()).toBeNull();
  });

  it('updateProgress persists counters and only writes cursor when provided', async () => {
    await db.iiifSourcesAsync.updateProgress(sourceId, { manifests_total: 3, manifests_imported: 1 });
    let row = await db.iiifSourcesAsync.getById(sourceId);
    expect(row.manifests_total).toBe(3);
    expect(row.manifests_imported).toBe(1);
    expect(row.cursor).toBeNull();

    await db.iiifSourcesAsync.updateProgress(sourceId, { manifests_imported: 2, cursor: 'offset:20' });
    row = await db.iiifSourcesAsync.getById(sourceId);
    expect(row.manifests_imported).toBe(2);
    expect(row.manifests_total).toBe(3); // unchanged (COALESCE)
    expect(row.cursor).toBe('offset:20');

    // Omitting cursor leaves the existing value untouched.
    await db.iiifSourcesAsync.updateProgress(sourceId, { manifests_imported: 3 });
    row = await db.iiifSourcesAsync.getById(sourceId);
    expect(row.cursor).toBe('offset:20');
  });

  it('appendLog is surfaced through getById', async () => {
    await db.iiifSourcesAsync.appendLog(sourceId, 'Fetched manifest cdm.royalfisk.1-0040134.0000');
    const row = await db.iiifSourcesAsync.getById(sourceId);
    expect(row.log).toMatch(/1-0040134/);
  });

  it('ledger gates duplicates: manifestImported / recordImportedManifest', async () => {
    const manifestId = 'https://iiif.library.ubc.ca/presentation/cdm.royalfisk.1-0040134.0000/manifest';
    expect(await db.iiifSourcesAsync.manifestImported(sourceId, manifestId)).toBe(false);
    await db.iiifSourcesAsync.recordImportedManifest(sourceId, manifestId, 101);
    expect(await db.iiifSourcesAsync.manifestImported(sourceId, manifestId)).toBe(true);
    // Re-recording is a no-op (INSERT OR IGNORE on the UNIQUE ledger key).
    await db.iiifSourcesAsync.recordImportedManifest(sourceId, manifestId, 999);
    const rows = await db.allAsync(
      'SELECT document_id FROM iiif_imported_manifests WHERE source_id = ? AND manifest_id = ?',
      [sourceId, manifestId]
    );
    expect(rows.length).toBe(1);
    expect(rows[0].document_id).toBe(101); // first write wins
  });

  it('markDone stamps last_synced_at and clears error', async () => {
    await db.iiifSourcesAsync.markDone(sourceId);
    const row = await db.iiifSourcesAsync.getById(sourceId);
    expect(row.status).toBe('done');
    expect(row.completed_at).toBeTruthy();
    expect(row.last_synced_at).toBeTruthy();
    expect(row.error).toBeNull();
  });

  it('resync requeues a done/failed source, resets cursor, preserves ledger', async () => {
    const changes = await db.iiifSourcesAsync.resync(sourceId);
    expect(changes).toBe(1);
    const row = await db.iiifSourcesAsync.getById(sourceId);
    expect(row.status).toBe('queued');
    expect(row.cursor).toBeNull();
    expect(row.completed_at).toBeNull();
    // Ledger untouched, so the re-crawl still de-dupes.
    const manifestId = 'https://iiif.library.ubc.ca/presentation/cdm.royalfisk.1-0040134.0000/manifest';
    expect(await db.iiifSourcesAsync.manifestImported(sourceId, manifestId)).toBe(true);
  });

  it('requeueForRetry returns a running source to the queue with the error recorded', async () => {
    await db.iiifSourcesAsync.claimNextQueued(); // back to running
    await db.iiifSourcesAsync.requeueForRetry(sourceId, 'UBC search 503');
    const row = await db.iiifSourcesAsync.getById(sourceId);
    expect(row.status).toBe('queued');
    expect(row.error).toBe('UBC search 503');
    expect(row.machine_id).toBeNull();
  });

  // UBC repository move (intent 261221-ubc-dams-migration).
  it('itemImported matches the item key under either repository prefix (FR3.1)', async () => {
    // The ledger above holds the cdm. form of royalfisk 1.0040134.
    expect(await db.iiifSourcesAsync.itemImported(sourceId, 'royalfisk', '1.0040134')).toBe(true);
    expect(await db.iiifSourcesAsync.itemImported(sourceId, 'royalfisk', '1.0040135')).toBe(false);
    expect(await db.iiifSourcesAsync.itemImported(sourceId + 1000, 'royalfisk', '1.0040134')).toBe(false);

    const { itemIdToManifestUrl } = require('../../utils/iiif/sources/ubc-oc');
    await db.iiifSourcesAsync.recordImportedManifest(
      sourceId, itemIdToManifestUrl('royalfisk', '1.0099999', 'dams'), 102
    );
    expect(await db.iiifSourcesAsync.itemImported(sourceId, 'royalfisk', '1.0099999')).toBe(true);
  });

  it('requeueForRetry counts requeues in a row and an import resets the count (FR6.2)', async () => {
    let row = await db.iiifSourcesAsync.getById(sourceId);
    const before = row.transient_requeues;
    await db.iiifSourcesAsync.claimNextQueued();
    expect(await db.iiifSourcesAsync.requeueForRetry(sourceId, 'e1')).toBe(before + 1);
    await db.iiifSourcesAsync.claimNextQueued();
    expect(await db.iiifSourcesAsync.requeueForRetry(sourceId, 'e2')).toBe(before + 2);

    row = await db.iiifSourcesAsync.getById(sourceId);
    // Progress without an import keeps the count.
    await db.iiifSourcesAsync.updateProgress(sourceId, { manifests_total: 9, manifests_imported: row.manifests_imported });
    expect((await db.iiifSourcesAsync.getById(sourceId)).transient_requeues).toBe(before + 2);
    // An import resets it.
    await db.iiifSourcesAsync.updateProgress(sourceId, { manifests_imported: row.manifests_imported + 1, items_skipped: 2 });
    row = await db.iiifSourcesAsync.getById(sourceId);
    expect(row.transient_requeues).toBe(0);
    expect(row.items_skipped).toBe(2);
  });

  it('resync resets the skip and retry counts, and is refused while a check is queued or running (FR5.6)', async () => {
    await db.runAsync(
      `UPDATE iiif_sources SET status = 'done', items_skipped = 4, transient_requeues = 2, check_status = 'running' WHERE id = ?`,
      [sourceId]
    );
    expect(await db.iiifSourcesAsync.resync(sourceId)).toBe(0);
    await db.runAsync(`UPDATE iiif_sources SET check_status = 'queued' WHERE id = ?`, [sourceId]);
    expect(await db.iiifSourcesAsync.resync(sourceId)).toBe(0);
    expect((await db.iiifSourcesAsync.getById(sourceId)).status).toBe('done');

    await db.runAsync(`UPDATE iiif_sources SET check_status = 'done' WHERE id = ?`, [sourceId]);
    expect(await db.iiifSourcesAsync.resync(sourceId)).toBe(1);
    const row = await db.iiifSourcesAsync.getById(sourceId);
    expect(row.status).toBe('queued');
    expect(row.items_skipped).toBe(0);
    expect(row.transient_requeues).toBe(0);
  });

  it('startCheck is refused while the sync is queued or running, or a check already is (FR5.6)', async () => {
    // After the resync above the sync is queued.
    expect((await db.iiifSourcesAsync.getById(sourceId)).status).toBe('queued');
    expect(await db.iiifSourcesAsync.startCheck(sourceId)).toBe(0);
    await db.iiifSourcesAsync.claimNextQueued();
    expect(await db.iiifSourcesAsync.startCheck(sourceId)).toBe(0); // running

    await db.iiifSourcesAsync.markDone(sourceId);
    await db.runAsync(
      `UPDATE iiif_sources SET check_cursor = 9, check_counts_json = '{"dspace":1}', check_error = 'old' WHERE id = ?`,
      [sourceId]
    );
    expect(await db.iiifSourcesAsync.startCheck(sourceId)).toBe(1);
    let row = await db.iiifSourcesAsync.getById(sourceId);
    expect(row.check_status).toBe('queued');
    expect(row.check_cursor).toBeNull();
    expect(row.check_counts_json).toBeNull();
    expect(row.check_error).toBeNull();
    expect(await db.iiifSourcesAsync.startCheck(sourceId)).toBe(0); // already queued

    const claimed = await db.iiifSourcesAsync.claimNextCheck();
    expect(claimed.id).toBe(sourceId);
    expect(claimed.check_status).toBe('running');
    expect(await db.iiifSourcesAsync.claimNextCheck()).toBeNull();
    expect(await db.iiifSourcesAsync.startCheck(sourceId)).toBe(0); // running
    expect(await db.iiifSourcesAsync.resync(sourceId)).toBe(0); // and the mirror

    await db.iiifSourcesAsync.markCheckDone(sourceId, { dspace: 2 });
    row = await db.iiifSourcesAsync.getById(sourceId);
    expect(row.check_status).toBe('done');
    expect(row.last_checked_at).toBeTruthy();
    expect(JSON.parse(row.check_counts_json)).toEqual({ dspace: 2 });
  });

  it('requeueStaleChecks requeues a running check with an old heartbeat and keeps its cursor', async () => {
    await db.runAsync(
      `UPDATE iiif_sources SET check_status = 'running', check_cursor = 12,
         check_heartbeat_at = datetime('now', '-1 hour') WHERE id = ?`,
      [sourceId]
    );
    expect(await db.iiifSourcesAsync.requeueStaleChecks()).toBe(1);
    const row = await db.iiifSourcesAsync.getById(sourceId);
    expect(row.check_status).toBe('queued');
    expect(row.check_cursor).toBe(12);
    await db.iiifSourcesAsync.markCheckFailed(sourceId, 'stopped for test');
    expect((await db.iiifSourcesAsync.getById(sourceId)).check_error).toBe('stopped for test');
    // Leave the sync where the next test expects it: back in the queue.
    expect(await db.iiifSourcesAsync.resync(sourceId)).toBe(1);
  });

  it('markFailed records the error and getCounts reflects it', async () => {
    await db.iiifSourcesAsync.claimNextQueued();
    await db.iiifSourcesAsync.markFailed(sourceId, 'fatal: manifest 404');
    const row = await db.iiifSourcesAsync.getById(sourceId);
    expect(row.status).toBe('failed');
    expect(row.error).toMatch(/404/);

    const counts = await db.iiifSourcesAsync.getCounts();
    expect(counts.total).toBeGreaterThanOrEqual(1);
    expect(counts.failed).toBeGreaterThanOrEqual(1);
  });
});
