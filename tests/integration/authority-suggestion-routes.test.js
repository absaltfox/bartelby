'use strict';

// Admin-only start for authority suggestion jobs (intent 261230 FR5):
// the full-corpus trigger refuses while a full-corpus job is queued or
// running, like the collection trigger ("Guards must be symmetric",
// docs/development-principles.md); retry stays idempotent; the backfill page
// shows each collection's unlinked entities, since nothing starts the job
// after extraction any more.

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret-for-jest-only-32ch';
process.env.DISABLE_BACKGROUND_WORKER = '1';
process.env.DATABASE_DRIVER = 'sqljs';
process.env.STORAGE_DRIVER = 'local';
process.env.BOOTSTRAP_ADMIN_TOKEN = 'test-bootstrap-token-for-jest';

const request = require('supertest');

function extractCsrfToken(html) {
  const match = html.match(/name="_csrf"\s+value="([^"]+)"/) || html.match(/meta name="csrf-token" content="([^"]+)"/);
  return match ? match[1] : null;
}

let app;
let db;
let adminAgent;
let csrf;

beforeAll(async () => {
  jest.resetModules();
  const { app: a, initApp } = require('../../server');
  await initApp();
  app = a;
  db = require('../../database/db');

  const setupAgent = request.agent(app);
  const setupPage = await setupAgent.get('/setup');
  await setupAgent
    .post('/setup')
    .type('form')
    .send({
      username: 'sj-admin',
      password: 'pw-abcdefgh99!',
      confirm: 'pw-abcdefgh99!',
      bootstrap_token: process.env.BOOTSTRAP_ADMIN_TOKEN,
      _csrf: extractCsrfToken(setupPage.text)
    });

  adminAgent = request.agent(app);
  const loginPage = await adminAgent.get('/login');
  const loginRes = await adminAgent
    .post('/login')
    .type('form')
    .send({ username: 'sj-admin', password: 'pw-abcdefgh99!', _csrf: extractCsrfToken(loginPage.text) });
  expect(loginRes.status).toBe(302);

  const page = await adminAgent.get('/admin/knowledge/authorities/backfill');
  csrf = extractCsrfToken(page.text);
}, 60_000);

async function fullCorpusActiveJobs() {
  return await db.allAsync(
    "SELECT id FROM authority_suggestion_jobs WHERE collection_id IS NULL AND status IN ('queued', 'running')"
  );
}

describe('POST /admin/knowledge/authorities/suggestion-jobs (FR5.2)', () => {
  it('refuses a second full-corpus job while one is queued, and says so', async () => {
    const first = await adminAgent
      .post('/admin/knowledge/authorities/suggestion-jobs')
      .type('form')
      .send({ _csrf: csrf });
    expect(first.status).toBe(302);
    expect(first.headers.location).toMatch(/suggestionJobQueued=\d+/);

    const second = await adminAgent
      .post('/admin/knowledge/authorities/suggestion-jobs')
      .type('form')
      .send({ _csrf: csrf });
    expect(second.status).toBe(302);
    expect(second.headers.location).toMatch(/error=/);
    expect(decodeURIComponent(second.headers.location)).toMatch(/already running or queued/);

    expect(await fullCorpusActiveJobs()).toHaveLength(1);
  });

  it('refuses while a full-corpus job is running', async () => {
    await db.runAsync("UPDATE authority_suggestion_jobs SET status = 'running' WHERE collection_id IS NULL AND status = 'queued'");

    const res = await adminAgent
      .post('/admin/knowledge/authorities/suggestion-jobs')
      .type('form')
      .send({ _csrf: csrf });

    expect(res.headers.location).toMatch(/error=/);
    expect(await fullCorpusActiveJobs()).toHaveLength(1);
  });
});

describe('retry stays idempotent (FR5.3)', () => {
  it('a second retry of a failed job returns the job the first one queued', async () => {
    const collectionId = await db.collectionsAsync.create({
      name: 'Retry Idempotent Routes', description: null,
      is_public: false, is_world_public: false,
      allow_export: false, auto_group_pages: false, createdBy: null
    });
    const failedId = await db.authoritySuggestionJobsAsync.create({ collection_id: collectionId });
    await db.runAsync("UPDATE authority_suggestion_jobs SET status = 'failed', error = 'boom' WHERE id = ?", [failedId]);

    const first = await adminAgent
      .post(`/admin/jobs/api/authority-suggestion/${failedId}/retry`)
      .set('x-csrf-token', csrf)
      .expect(200);
    const second = await adminAgent
      .post(`/admin/jobs/api/authority-suggestion/${failedId}/retry`)
      .set('x-csrf-token', csrf)
      .expect(200);

    expect(second.body.alreadyQueued).toBe(true);
    expect(second.body.newJobId).toBe(first.body.newJobId);
  });
});

// Review R-07: the repair refuses while a suggestion job is active (R-01), and
// the other direction holds too: while a repair apply holds its lease (the
// `settings` row `authority_repair_lease`, an ISO start time), no suggestion
// job can be created by any route and the worker claims none, because a job
// claimed mid-repair could link to an authority the repair then merges away
// or deletes (FR10.1, NFR3; docs/development-principles.md "Guards must be
// symmetric"). A lease older than 15 minutes counts as released, so a crashed
// request cannot block jobs for ever.
describe('suggestion jobs while an authority repair holds its lease (review R-07)', () => {
  const LEASE_KEY = 'authority_repair_lease';
  let collectionId;
  let failedId;

  async function setLease(value) {
    await db.runAsync('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [LEASE_KEY, value]);
  }

  async function jobCount() {
    return Number((await db.getAsync('SELECT COUNT(*) AS n FROM authority_suggestion_jobs')).n);
  }

  async function insertQueuedJobDirectly() {
    // Bypasses create(): stands for a job queued just before the lease was taken.
    return Number((await db.runAsync(
      "INSERT INTO authority_suggestion_jobs (collection_id, status) VALUES (?, 'queued')", [collectionId]
    )).lastInsertRowid);
  }

  beforeAll(async () => {
    // Earlier tests leave active jobs; finish them so only the lease can refuse.
    await db.runAsync("UPDATE authority_suggestion_jobs SET status = 'done' WHERE status IN ('queued', 'running')");
    collectionId = await db.collectionsAsync.create({
      name: 'Repair Lease Routes', description: null,
      is_public: false, is_world_public: false,
      allow_export: false, auto_group_pages: false, createdBy: null
    });
    failedId = await db.authoritySuggestionJobsAsync.create({ collection_id: collectionId });
    await db.runAsync("UPDATE authority_suggestion_jobs SET status = 'failed', error = 'boom' WHERE id = ?", [failedId]);
  });

  afterEach(async () => {
    await db.runAsync('DELETE FROM settings WHERE key = ?', [LEASE_KEY]);
    await db.runAsync("UPDATE authority_suggestion_jobs SET status = 'done' WHERE status IN ('queued', 'running')");
  });

  describe('with a live lease', () => {
    beforeEach(async () => {
      await setLease(new Date().toISOString());
    });

    it('the full-corpus trigger refuses and queues nothing', async () => {
      const before = await jobCount();
      const res = await adminAgent.post('/admin/knowledge/authorities/suggestion-jobs').type('form').send({ _csrf: csrf });
      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(/error=/);
      expect(decodeURIComponent(res.headers.location)).toMatch(/authority repair/i);
      expect(await jobCount()).toBe(before);
    });

    it('the collection trigger refuses and queues nothing', async () => {
      const before = await jobCount();
      const res = await adminAgent.post(`/admin/knowledge/authorities/suggestion-jobs/collection/${collectionId}`).type('form').send({ _csrf: csrf });
      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(/error=/);
      expect(decodeURIComponent(res.headers.location)).toMatch(/authority repair/i);
      expect(await jobCount()).toBe(before);
    });

    it('the Jobs page retry refuses and queues nothing', async () => {
      const before = await jobCount();
      const res = await adminAgent
        .post(`/admin/jobs/api/authority-suggestion/${failedId}/retry`)
        .set('x-csrf-token', csrf);
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/authority repair/i);
      expect(await jobCount()).toBe(before);
    });

    it('the worker claim leaves a queued job queued', async () => {
      const queuedId = await insertQueuedJobDirectly();
      expect(await db.authoritySuggestionJobsAsync.claimNextQueued()).toBeNull();
      expect((await db.getAsync('SELECT status FROM authority_suggestion_jobs WHERE id = ?', [queuedId])).status).toBe('queued');
    });
  });

  describe.each([
    ['released', () => ''],
    ['older than 15 minutes', () => new Date(Date.now() - 16 * 60 * 1000).toISOString()]
  ])('with a lease that is %s', (_label, leaseValue) => {
    beforeEach(async () => {
      await setLease(leaseValue());
    });

    it('the trigger queues a job', async () => {
      const res = await adminAgent.post(`/admin/knowledge/authorities/suggestion-jobs/collection/${collectionId}`).type('form').send({ _csrf: csrf });
      expect(res.headers.location).toMatch(/suggestionJobQueued=\d+/);
    });

    it('the worker claims a queued job', async () => {
      const queuedId = await insertQueuedJobDirectly();
      const claimed = await db.authoritySuggestionJobsAsync.claimNextQueued();
      expect(claimed && Number(claimed.id)).toBe(queuedId);
    });
  });
});

describe('backfill page shows unlinked entities (FR5.4)', () => {
  it('shows each collection\'s number of entities with no authority', async () => {
    const collectionId = await db.collectionsAsync.create({
      name: 'Unlinked Count Collection', description: null,
      is_public: false, is_world_public: false,
      allow_export: false, auto_group_pages: false, createdBy: null
    });
    const authorityId = await db.authoritiesAsync.create({
      authority_type: 'person', canonical_name: 'Unlinked Count Linked', description: null, properties: {}
    });
    const names = ['Unlinked Count One', 'Unlinked Count Two', 'Unlinked Count Linked'];
    for (const [i, name] of names.entries()) {
      const docId = await db.documentsAsync.create({
        title: `Unlinked count doc ${i}`, date_created: '1890-01-01',
        description: null, image_path: `/uploads/unlinked-${i}.png`, metadata: {}
      });
      await db.documentCollectionsAsync.add(docId, collectionId);
      const entityId = await db.entitiesAsync.create({
        entity_type: 'person', canonical_name: name, description: null, properties: {},
        authority_id: name.endsWith('Linked') ? Number(authorityId) : null
      });
      const transcriptId = await db.transcriptsAsync.create({
        document_id: docId, content: name, transcriber: 'Test', version: 1, notes: null, is_best: true
      });
      await db.citationsAsync.create({
        entity_id: entityId, relationship_id: null, transcript_id: transcriptId,
        document_id: docId, passage_start: 0, passage_end: name.length, passage_text: name,
        extraction_method: 'test', extraction_model: 'jest', confidence: 1,
        approval_status: 'approved', approval_method: 'manual'
      });
    }

    const res = await adminAgent.get('/admin/knowledge/authorities/backfill').expect(200);
    expect(res.text).toMatch(/Unlinked Count Collection[\s\S]*?3 entities[\s\S]*?2 unlinked/);
  });
});
