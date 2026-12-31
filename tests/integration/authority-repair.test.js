'use strict';

// Admin repair of the damage authority link flapping left behind (intent
// 261230 FR10, NFR3): a dry-run preview, then an explicit, CSRF-protected,
// admin-only, audited POST that merges normalized duplicates into the FR3.3
// survivor through the authority merge path, deletes only provably unused
// authorities, relabels reviewer-less rejections `superseded`, and clears
// authority_id = 0. Governing docs: docs/development-principles.md
// "Corpus mutations require an explicit admin trigger";
// docs/knowledge-graph-design.md "Authority Suggestion Jobs".

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret-for-jest-only-32ch';
process.env.DISABLE_BACKGROUND_WORKER = '1';
process.env.DATABASE_DRIVER = 'sqljs';
process.env.STORAGE_DRIVER = 'local';
process.env.BOOTSTRAP_ADMIN_TOKEN = 'test-bootstrap-token-for-jest';

const request = require('supertest');
const bcrypt = require('bcryptjs');

function extractCsrfToken(html) {
  const match = html.match(/name="_csrf"\s+value="([^"]+)"/) || html.match(/meta name="csrf-token" content="([^"]+)"/);
  return match ? match[1] : null;
}

const REPAIR_PATH = '/admin/knowledge/authorities/repair';

let app;
let db;
let audit;
let adminAgent;
let userAgent;
let curatorId;
const ids = {};

async function login(agent, username, password) {
  const page = await agent.get('/login');
  const res = await agent.post('/login').type('form')
    .send({ username, password, _csrf: extractCsrfToken(page.text) });
  expect(res.status).toBe(302);
}

async function makeAuthority(name, extra = {}) {
  return Number(await db.authoritiesAsync.create({
    authority_type: 'person', canonical_name: name, description: null, properties: {}, ...extra
  }));
}

async function makeEntity(name, authorityId = null) {
  return Number(await db.entitiesAsync.create({
    entity_type: 'person', canonical_name: name, description: null, properties: {}, authority_id: authorityId
  }));
}

async function insertSuggestion(entityId, authorityId, status, reviewer = null) {
  return Number((await db.runAsync(`
    INSERT INTO authority_link_suggestions (entity_id, suggested_authority_id, confidence, match_method, status, reviewed_by_user_id)
    VALUES (?, ?, 0.8, 'embedding', ?, ?)
  `, [entityId, authorityId, status, reviewer])).lastInsertRowid);
}

async function snapshot() {
  return {
    authorities: await db.allAsync('SELECT id, canonical_name FROM authorities ORDER BY id'),
    entities: await db.allAsync('SELECT id, authority_id FROM entities ORDER BY id'),
    suggestions: await db.allAsync('SELECT id, suggested_authority_id, status FROM authority_link_suggestions ORDER BY id')
  };
}

async function freshToken(agent) {
  const page = await agent.get('/admin/knowledge/authorities/backfill');
  return extractCsrfToken(page.text);
}

// The refusal message from a redirect's `error` query parameter.
function redirectError(res) {
  return new URL(res.headers.location, 'http://localhost').searchParams.get('error') || '';
}

function repairAuditCalls(spy) {
  return spy.mock.calls.filter(([action]) => action === 'admin.authority_repair_applied');
}

beforeAll(async () => {
  jest.resetModules();
  const { app: a, initApp } = require('../../server');
  await initApp();
  app = a;
  db = require('../../database/db');
  audit = require('../../utils/audit-log');

  const setupAgent = request.agent(app);
  const setupPage = await setupAgent.get('/setup');
  await setupAgent.post('/setup').type('form').send({
    username: 'repair-admin',
    password: 'pw-abcdefgh99!',
    confirm: 'pw-abcdefgh99!',
    bootstrap_token: process.env.BOOTSTRAP_ADMIN_TOKEN,
    _csrf: extractCsrfToken(setupPage.text)
  });
  adminAgent = request.agent(app);
  await login(adminAgent, 'repair-admin', 'pw-abcdefgh99!');

  curatorId = await db.usersAsync.create({
    username: 'repair-reader',
    email: 'repair-reader@example.com',
    passwordHash: bcrypt.hashSync('pw-abcdefgh99!', 4),
    role: 'user',
    status: 'active',
    accessAll: false,
    canUseSystemApiKeys: false
  });
  userAgent = request.agent(app);
  await login(userAgent, 'repair-reader', 'pw-abcdefgh99!');

  // Normalized duplicates: "Rex Dupwell." has the most members, so it survives (FR3.3).
  ids.dupA = await makeAuthority('Rex Dupwell');
  ids.dupB = await makeAuthority('Rex Dupwell.');
  ids.dupC = await makeAuthority('rex dupwell');
  ids.memberA = await makeEntity('Rex Dupwell', ids.dupA);
  ids.memberB1 = await makeEntity('Rex Dupwell', ids.dupB);
  ids.memberB2 = await makeEntity('R. Dupwell', ids.dupB);
  ids.pendingToA = await insertSuggestion(await makeEntity('Rex Dupwel'), ids.dupA, 'pending');

  // Unused, and authorities that must be kept.
  ids.unused = await makeAuthority('Unused Orphan Zed');
  ids.described = await makeAuthority('Described Orphan Zed', { description: 'Curator notes on this person.' });
  ids.withProps = await makeAuthority('Propertied Orphan Zed', { properties: { born: '1851' } });
  ids.suggested = await makeAuthority('Suggested Orphan Zed');
  ids.curatorRejected = await insertSuggestion(await makeEntity('Suggested Orphan'), ids.suggested, 'rejected', curatorId);

  // A real link elsewhere that nothing may touch (NFR3).
  ids.keptAuthority = await makeAuthority('Steady Linkholm');
  ids.keptEntity = await makeEntity('Steady Linkholm', ids.keptAuthority);

  // Reviewer-less rejection from the old job churn.
  ids.systemRejected = await insertSuggestion(await makeEntity('Churned Name'), ids.keptAuthority, 'rejected');

  // authority_id = 0 from the old unlink (FR7); written with the foreign key
  // check off, as on a Turso connection that lost the pragma.
  ids.zeroEntity = await makeEntity('Zero Linked');
  await db.runAsync('PRAGMA foreign_keys = OFF');
  await db.runAsync('UPDATE entities SET authority_id = 0 WHERE id = ?', [ids.zeroEntity]);
  await db.runAsync('PRAGMA foreign_keys = ON');
}, 60_000);

afterEach(() => {
  jest.restoreAllMocks();
});

describe('authority repair (FR10)', () => {
  it('the preview shows each repair and writes nothing (FR10.1)', async () => {
    const before = await snapshot();
    const res = await adminAgent.get(REPAIR_PATH).expect(200);
    expect(res.text).toMatch(/Rex Dupwell/);
    expect(res.text).toMatch(/Unused Orphan Zed/);
    expect(res.text).toMatch(/kept, could not confirm unused/i);
    expect(res.text).toMatch(/Described Orphan Zed/);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a non-admin (FR10.1)', async () => {
    const before = await snapshot();
    await userAgent.get(REPAIR_PATH).expect(403);
    const token = extractCsrfToken((await userAgent.get('/')).text);
    await userAgent.post(REPAIR_PATH).type('form').send({ _csrf: token }).expect(403);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a post without a CSRF token (FR10.1)', async () => {
    const before = await snapshot();
    const res = await adminAgent.post(REPAIR_PATH).type('form').send({});
    expect(res.status).toBe(302);
    expect(res.headers.location).not.toMatch(/repair/);
    expect(await snapshot()).toEqual(before);
  });

  // Review R-01: a suggestion job reads its authority list once and then links
  // to the ids it chose, so a merge or delete underneath it would point links
  // at a removed authority. The apply refuses while any job is queued or
  // running (FR10.1, NFR3; docs/development-principles.md "Guards must be
  // symmetric").
  describe.each(['queued', 'running'])('while a suggestion job is %s (review R-01)', (status) => {
    let jobId;

    beforeEach(async () => {
      jobId = await db.authoritySuggestionJobsAsync.create({ collection_id: null });
      if (status === 'running') {
        await db.runAsync("UPDATE authority_suggestion_jobs SET status = 'running' WHERE id = ?", [jobId]);
      }
    });

    afterEach(async () => {
      await db.runAsync('DELETE FROM authority_suggestion_jobs WHERE id = ?', [jobId]);
    });

    // docs/ui-template-standards.md "Hide unavailable actions": an in-flight
    // precondition replaces the button with a status chip, not `disabled`.
    it('the preview says the apply is unavailable and offers no apply form', async () => {
      const res = await adminAgent.get(REPAIR_PATH).expect(200);
      expect(res.text).toMatch(/unavailable until the authority suggestion job/i);
      expect(res.text).toMatch(/status-badge status-running/);
      expect(res.text).not.toMatch(/<form method="POST" action="\/admin\/knowledge\/authorities\/repair"/);
    });

    it('the apply writes nothing, logs no audit event and redirects with an error', async () => {
      const before = await snapshot();
      const spy = jest.spyOn(audit, 'log');
      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(/repair\?error=/);
      expect(res.headers.location).not.toMatch(/applied=1/);
      expect(await snapshot()).toEqual(before);
      expect(repairAuditCalls(spy)).toHaveLength(0);
    });

    // Review R-08: a job stuck in `running` (a crashed worker) would block the
    // repair until a restart, so the notice and the refusal name the job, show
    // its last heartbeat and point to force-fail on the Jobs page (FR9.2,
    // FR10.1; docs/background-jobs.md).
    const HEARTBEAT = '2026-12-30 10:15:00';
    const heartbeatText = status === 'running' ? new RegExp(`last heartbeat ${HEARTBEAT}`, 'i') : /no heartbeat yet/i;

    async function setHeartbeat() {
      if (status === 'running') {
        await db.runAsync('UPDATE authority_suggestion_jobs SET heartbeat_at = ? WHERE id = ?', [HEARTBEAT, jobId]);
      }
    }

    it('the preview names the job, its last heartbeat and the force-fail on the Jobs page (review R-08)', async () => {
      await setHeartbeat();
      const res = await adminAgent.get(REPAIR_PATH).expect(200);
      expect(res.text).toMatch(new RegExp(`job #${jobId}\\b`));
      expect(res.text).toMatch(heartbeatText);
      expect(res.text).toMatch(/force-fail/i);
      expect(res.text).toMatch(/href="\/admin\/jobs"/);
    });

    it('the refused apply names the job, its last heartbeat and the force-fail on the Jobs page (review R-08)', async () => {
      await setHeartbeat();
      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      const message = redirectError(res);
      expect(message).toMatch(new RegExp(`job #${jobId}\\b`));
      expect(message).toMatch(heartbeatText);
      expect(message).toMatch(/force-fail/i);
      expect(message).toContain('/admin/jobs');
    });
  });

  it('apply repairs each kind and writes one audit event (FR10.2-FR10.5)', async () => {
    const spy = jest.spyOn(audit, 'log');
    const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/repair\?applied=1/);

    // FR10.2: duplicates merged into the survivor through the merge path.
    const survivors = await db.allAsync("SELECT id FROM authorities WHERE canonical_name LIKE '%upwell%'");
    expect(survivors.map((r) => r.id)).toEqual([ids.dupB]);
    for (const id of [ids.memberA, ids.memberB1, ids.memberB2]) {
      expect((await db.getAsync('SELECT authority_id FROM entities WHERE id = ?', [id])).authority_id).toBe(ids.dupB);
    }
    expect((await db.getAsync('SELECT suggested_authority_id FROM authority_link_suggestions WHERE id = ?', [ids.pendingToA])).suggested_authority_id).toBe(ids.dupB);

    // FR10.3: only the provably unused authority is deleted.
    const remaining = (await db.allAsync('SELECT id FROM authorities')).map((r) => r.id);
    expect(remaining).not.toContain(ids.unused);
    for (const id of [ids.described, ids.withProps, ids.suggested, ids.keptAuthority]) {
      expect(remaining).toContain(id);
    }

    // FR10.4: reviewer-less rejections relabelled; curator rejections kept.
    expect((await db.getAsync('SELECT status FROM authority_link_suggestions WHERE id = ?', [ids.systemRejected])).status).toBe('superseded');
    expect((await db.getAsync('SELECT status FROM authority_link_suggestions WHERE id = ?', [ids.curatorRejected])).status).toBe('rejected');

    // FR10.5: authority_id = 0 cleared to NULL.
    expect((await db.getAsync('SELECT authority_id FROM entities WHERE id = ?', [ids.zeroEntity])).authority_id).toBeNull();

    // NFR3: a real link outside the merge is untouched.
    expect((await db.getAsync('SELECT authority_id FROM entities WHERE id = ?', [ids.keptEntity])).authority_id).toBe(ids.keptAuthority);

    const events = repairAuditCalls(spy);
    expect(events).toHaveLength(1);
    expect(events[0][1]).toMatchObject({ mergedAuthorities: 2, deletedAuthorities: 1, relabeledSuggestions: 1, clearedZeroLinks: 1 });
  });

  it('a second apply changes nothing (FR10.6)', async () => {
    const before = await snapshot();
    const spy = jest.spyOn(audit, 'log');
    const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
    expect(res.status).toBe(302);
    expect(await snapshot()).toEqual(before);
    const events = repairAuditCalls(spy);
    expect(events).toHaveLength(1);
    expect(events[0][1]).toMatchObject({ mergedAuthorities: 0, deletedAuthorities: 0, relabeledSuggestions: 0, clearedZeroLinks: 0 });
  });

  // Review R-05: the merge path moves members by a bulk UPDATE, so the repair
  // writes one entity_changes row per moved entity (FR10.2, FR6.1;
  // docs/development-principles.md "Keep Evidence Traceable"). Runs after both
  // applies, so it also shows the second apply added no rows.
  it('each entity a repair merge moved has one entity_changes row naming the repair (review R-05)', async () => {
    const admin = await db.getAsync("SELECT id FROM users WHERE username = 'repair-admin'");
    const moved = await db.allAsync(
      "SELECT * FROM entity_changes WHERE entity_id = ? AND field = 'authority_id'", [ids.memberA]
    );
    expect(moved).toHaveLength(1);
    expect(moved[0].old_value).toBe(String(ids.dupA));
    expect(moved[0].new_value).toBe(String(ids.dupB));
    expect(Number(moved[0].changed_by_user_id)).toBe(Number(admin.id));
    expect(moved[0].change_note).toMatch(/authority repair/i);
    expect(moved[0].change_note).toContain(`#${ids.dupA}`);

    // Members already on the survivor did not move and get no row.
    const unmoved = await db.allAsync(
      "SELECT id FROM entity_changes WHERE entity_id IN (?, ?) AND field = 'authority_id'", [ids.memberB1, ids.memberB2]
    );
    expect(unmoved).toHaveLength(0);
  });

  // Review R-07: the exclusion runs both ways. While an apply runs it holds a
  // lease (the `settings` row `authority_repair_lease`), so no suggestion job
  // can be created and the worker claims none; the lease is released when the
  // apply finishes or fails; a second apply refuses while a live lease
  // exists; a lease older than 15 minutes counts as released (FR10.1, NFR3;
  // docs/development-principles.md "Guards must be symmetric").
  describe('the repair lease (review R-07)', () => {
    const LEASE_KEY = 'authority_repair_lease';

    async function leaseValue() {
      const row = await db.getAsync('SELECT value FROM settings WHERE key = ?', [LEASE_KEY]);
      return row ? row.value : null;
    }

    async function cleanUpJobs() {
      await db.runAsync('DELETE FROM authority_suggestion_jobs');
    }

    afterEach(async () => {
      await db.runAsync('DELETE FROM settings WHERE key = ?', [LEASE_KEY]);
      await cleanUpJobs();
    });

    it('while the apply runs no suggestion job is created or claimed, and the lease is released after', async () => {
      const originalTransaction = db.withTransactionAsync;
      const midApply = {};
      jest.spyOn(db, 'withTransactionAsync').mockImplementationOnce(async (fn) => {
        midApply.lease = await leaseValue();
        try {
          midApply.createdJobId = await db.authoritySuggestionJobsAsync.create({ collection_id: null });
        } catch (err) {
          midApply.createError = err;
        }
        const queuedId = Number((await db.runAsync(
          "INSERT INTO authority_suggestion_jobs (collection_id, status) VALUES (NULL, 'queued')"
        )).lastInsertRowid);
        midApply.claimed = await db.authoritySuggestionJobsAsync.claimNextQueued();
        midApply.queuedStatus = (await db.getAsync('SELECT status FROM authority_suggestion_jobs WHERE id = ?', [queuedId])).status;
        await db.runAsync('DELETE FROM authority_suggestion_jobs WHERE id = ?', [queuedId]);
        return originalTransaction.call(db, fn);
      });

      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      expect(res.headers.location).toMatch(/applied=1/);

      expect(midApply.lease).toBeTruthy();
      expect(midApply.createdJobId).toBeUndefined();
      expect(midApply.createError && midApply.createError.code).toBe('AUTHORITY_REPAIR_IN_PROGRESS');
      expect(midApply.claimed).toBeNull();
      expect(midApply.queuedStatus).toBe('queued');

      // Released: a job can be created again.
      expect(await leaseValue()).toBeFalsy();
      expect(await db.authoritySuggestionJobsAsync.create({ collection_id: null })).toBeTruthy();
    });

    it('an apply that fails releases the lease', async () => {
      jest.spyOn(db, 'withTransactionAsync').mockRejectedValueOnce(new Error('repair write failed'));
      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      expect(res.headers.location || '').not.toMatch(/applied=1/);
      expect(await leaseValue()).toBeFalsy();
      expect(await db.authoritySuggestionJobsAsync.create({ collection_id: null })).toBeTruthy();
    });

    it('a second apply refuses while a live lease exists, and writes nothing', async () => {
      const held = new Date().toISOString();
      await db.runAsync('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [LEASE_KEY, held]);
      const before = await snapshot();
      const spy = jest.spyOn(audit, 'log');
      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(/repair\?error=/);
      expect(redirectError(res)).toMatch(/another authority repair/i);
      expect(await snapshot()).toEqual(before);
      expect(repairAuditCalls(spy)).toHaveLength(0);
      // The other apply's lease is left alone.
      expect(await leaseValue()).toBe(held);
    });

    it('a lease older than 15 minutes counts as released', async () => {
      await db.runAsync('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [
        LEASE_KEY, new Date(Date.now() - 16 * 60 * 1000).toISOString()
      ]);
      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      expect(res.headers.location).toMatch(/applied=1/);
      expect(await leaseValue()).toBeFalsy();
    });
  });
});
