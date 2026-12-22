'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');

// feat/iiif-ingestion Phase 1d — an iiif_source left 'running' by an unclean
// shutdown must be REQUEUED (not failed) on the next startup, because the
// iiif_imported_manifests ledger makes the re-crawl idempotent. Mirrors the
// existing sentiment-stale-recovery test harness.
describe('IIIF sync stale-source recovery', () => {
  let db;
  let tmpDir;

  async function reset() {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iiif-stale-'));
    process.env.DATABASE_URL = `file:${path.join(tmpDir, 'test.db')}`;
    process.env.STORAGE_DRIVER = 'local';
    jest.resetModules();
    db = require('../../database/db');
    await db.initializeSchema({ runStaleJobRecovery: false });
    await db.runAsync(`INSERT INTO collections (id, name) VALUES (1, 'Coll')`);
  }

  afterEach(async () => {
    if (db && db.closeAsync) await db.closeAsync();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('running + machine_id NULL → requeued after recovery', async () => {
    await reset();
    await db.runAsync(
      `INSERT INTO iiif_sources (id, collection_id, source_type, status, started_at, last_heartbeat_at)
       VALUES (1, 1, 'ubc_oc', 'running', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    );
    await db.initializeSchema({ runStaleJobRecovery: true });
    const row = await db.getAsync(`SELECT status, started_at, completed_at FROM iiif_sources WHERE id = 1`);
    expect(row.status).toBe('queued');
    expect(row.started_at).toBeNull();
    expect(row.completed_at).toBeNull();
  });

  test('running + machine_id set is left for the heartbeat sweeper (not requeued at startup)', async () => {
    await reset();
    await db.runAsync(
      `INSERT INTO iiif_sources (id, collection_id, source_type, status, machine_id)
       VALUES (2, 1, 'ubc_oc', 'running', 'fly-machine-abc')`
    );
    await db.initializeSchema({ runStaleJobRecovery: true });
    const row = await db.getAsync(`SELECT status FROM iiif_sources WHERE id = 2`);
    expect(row.status).toBe('running');
  });

  // UBC repository move (intent 261221-ubc-dams-migration, R-03): a repository
  // check left running by an unclean shutdown is requeued and keeps its resume
  // cursor; the sync status beside it is untouched.
  test('a running repository check is requeued with check_cursor kept', async () => {
    await reset();
    await db.runAsync(
      `INSERT INTO iiif_sources (id, collection_id, source_type, status, check_status, check_cursor, check_heartbeat_at, check_counts_json)
       VALUES (4, 1, 'ubc_oc', 'done', 'running', 57, CURRENT_TIMESTAMP, '{"dspace":3}')`
    );
    await db.initializeSchema({ runStaleJobRecovery: true });
    const row = await db.getAsync(
      `SELECT status, check_status, check_cursor, check_heartbeat_at, check_counts_json FROM iiif_sources WHERE id = 4`
    );
    expect(row.check_status).toBe('queued');
    expect(row.check_cursor).toBe(57);
    expect(row.check_heartbeat_at).toBeNull();
    expect(row.check_counts_json).toBe('{"dspace":3}');
    expect(row.status).toBe('done');
  });

  test('a done repository check is untouched by recovery', async () => {
    await reset();
    await db.runAsync(
      `INSERT INTO iiif_sources (id, collection_id, source_type, status, check_status)
       VALUES (5, 1, 'ubc_oc', 'done', 'done')`
    );
    await db.initializeSchema({ runStaleJobRecovery: true });
    const row = await db.getAsync(`SELECT check_status FROM iiif_sources WHERE id = 5`);
    expect(row.check_status).toBe('done');
  });

  test('done sources are untouched by recovery', async () => {
    await reset();
    await db.runAsync(
      `INSERT INTO iiif_sources (id, collection_id, source_type, status)
       VALUES (3, 1, 'ubc_oc', 'done')`
    );
    await db.initializeSchema({ runStaleJobRecovery: true });
    const row = await db.getAsync(`SELECT status FROM iiif_sources WHERE id = 3`);
    expect(row.status).toBe('done');
  });
});
