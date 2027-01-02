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

  // Production incident 2027-01-01 (deployment-log.md "Repair applied, then
  // undone"): the merge grouped by normalizeForMatching, which strips
  // honorifics, so it merged "Mrs. Ward", "Mrs Ward" and "Ward" into
  // "Mr. Ward" (21 such groups). FR4.1a's honorific classes now split a
  // normalized group that holds both a male and a female name: each class
  // merges within itself, and names with no or a neutral honorific are left
  // for a curator, because they could belong to either (FR10.2, FR4.1a, NFR3).
  // Runs after the applies above, so only these fixtures have work to do.
  describe('honorific classes split a duplicate group (FR10.2, FR4.1a)', () => {
    const honorificIds = {};

    async function authorityOf(entityId) {
      return Number((await db.getAsync('SELECT authority_id FROM entities WHERE id = ?', [entityId])).authority_id);
    }

    beforeAll(async () => {
      honorificIds.mrWard = await makeAuthority('Mr. Ward');
      honorificIds.mrsWardDot = await makeAuthority('Mrs. Ward');
      honorificIds.mrsWard = await makeAuthority('Mrs Ward');
      honorificIds.ward = await makeAuthority('Ward');
      honorificIds.mrWardMembers = [
        await makeEntity('Mr. Ward', honorificIds.mrWard),
        await makeEntity('Mr Ward', honorificIds.mrWard),
        await makeEntity('Mr. Ward', honorificIds.mrWard)
      ];
      honorificIds.mrsWardDotMembers = [
        await makeEntity('Mrs. Ward', honorificIds.mrsWardDot),
        await makeEntity('Mrs. Ward', honorificIds.mrsWardDot)
      ];
      honorificIds.mrsWardMember = await makeEntity('Mrs Ward', honorificIds.mrsWard);
      honorificIds.wardMember = await makeEntity('Ward', honorificIds.ward);

      // No honorific on either side: the normalized-name merge is unchanged.
      honorificIds.popeSpaced = await makeAuthority('A. D. Pope');
      honorificIds.popeTight = await makeAuthority('A.D. Pope');
      honorificIds.popeSpacedMembers = [
        await makeEntity('A. D. Pope', honorificIds.popeSpaced),
        await makeEntity('A. D. Pope', honorificIds.popeSpaced)
      ];
      honorificIds.popeTightMember = await makeEntity('A.D. Pope', honorificIds.popeTight);
    });

    it('the preview merges within each honorific class and counts the names left for a curator', async () => {
      const { planRepair } = require('../../utils/authority-repair');
      const plan = await planRepair();
      const groups = plan.samples.mergeGroups.map((g) => ({
        survivor: g.survivor.id,
        merged: g.merged.map((a) => a.id)
      }));
      expect(groups).toEqual([
        { survivor: honorificIds.mrsWardDot, merged: [honorificIds.mrsWard] },
        { survivor: honorificIds.popeSpaced, merged: [honorificIds.popeTight] }
      ]);
      expect(plan.counts).toMatchObject({ mergeGroups: 2, mergedAuthorities: 2, splitGroups: 1, leftForCurator: 1 });

      const split = plan.samples.splitGroups;
      expect(split).toHaveLength(1);
      expect(split[0].male.map((a) => a.id)).toEqual([honorificIds.mrWard]);
      // Plan Step 44 split the `female` list into `femaleMarried` and
      // `femaleUnmarried`; this pin read `female` and changed on purpose.
      expect(split[0].femaleMarried.map((a) => a.id)).toEqual([honorificIds.mrsWardDot, honorificIds.mrsWard]);
      expect(split[0].femaleUnmarried).toEqual([]);
      expect(split[0].leftForCurator.map((a) => a.id)).toEqual([honorificIds.ward]);

      const res = await adminAgent.get(REPAIR_PATH).expect(200);
      expect(res.text).toMatch(/split by honorific/i);
      expect(res.text).toMatch(/left for a curator/i);
      expect(res.text).toMatch(/Mr\. Ward/);
      expect(res.text).toMatch(/Mrs Ward/);
    });

    it('the apply never merges a male and a female name, and leaves the un-titled name alone', async () => {
      const spy = jest.spyOn(audit, 'log');
      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      expect(res.headers.location).toMatch(/repair\?applied=1/);

      const remaining = (await db.allAsync('SELECT id FROM authorities')).map((r) => Number(r.id));
      // "Mr. Ward" stays alone with its own members.
      expect(remaining).toContain(honorificIds.mrWard);
      for (const id of honorificIds.mrWardMembers) expect(await authorityOf(id)).toBe(honorificIds.mrWard);
      // "Mrs. Ward" and "Mrs Ward" merge with each other (FR3.3 survivor inside the class).
      expect(remaining).toContain(honorificIds.mrsWardDot);
      expect(remaining).not.toContain(honorificIds.mrsWard);
      for (const id of [...honorificIds.mrsWardDotMembers, honorificIds.mrsWardMember]) {
        expect(await authorityOf(id)).toBe(honorificIds.mrsWardDot);
      }
      // The un-titled "Ward" is merged into neither.
      expect(remaining).toContain(honorificIds.ward);
      expect(await authorityOf(honorificIds.wardMember)).toBe(honorificIds.ward);
      // "A. D. Pope" and "A.D. Pope" still merge.
      expect(remaining).not.toContain(honorificIds.popeTight);
      expect(await authorityOf(honorificIds.popeTightMember)).toBe(honorificIds.popeSpaced);

      const events = repairAuditCalls(spy);
      expect(events).toHaveLength(1);
      expect(events[0][1]).toMatchObject({ mergedAuthorities: 2 });
    });

    it('a second apply leaves the split names as they are (FR10.6)', async () => {
      const before = await snapshot();
      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      expect(res.headers.location).toMatch(/applied=1/);
      expect(await snapshot()).toEqual(before);
    });
  });

  // Review R-11: the split above fired only when a group held both a male and
  // a female name, so {"Mrs. Ward", "Dr Ward", "Ward"} still merged "Dr Ward"
  // and "Ward" into the female name, although either could be a man. Any
  // gendered name in a group now leaves its untitled and neutral-titled names
  // for a curator; only names of the same class merge. A group with no
  // gendered name merges as before (FR10.2, FR4.1a, NFR3;
  // docs/knowledge-graph-design.md "Authority repair").
  describe('a gendered name keeps untitled and neutral names out of its merge (review R-11)', () => {
    const r11 = {};

    async function authorityOf(entityId) {
      return Number((await db.getAsync('SELECT authority_id FROM entities WHERE id = ?', [entityId])).authority_id);
    }

    beforeAll(async () => {
      r11.mrsQuillDot = await makeAuthority('Mrs. Quill');
      r11.mrsQuill = await makeAuthority('Mrs Quill');
      r11.drQuill = await makeAuthority('Dr Quill');
      r11.quill = await makeAuthority('Quill');
      r11.mrsQuillDotMembers = [
        await makeEntity('Mrs. Quill', r11.mrsQuillDot),
        await makeEntity('Mrs. Quill', r11.mrsQuillDot)
      ];
      r11.mrsQuillMember = await makeEntity('Mrs Quill', r11.mrsQuill);
      r11.drQuillMember = await makeEntity('Dr Quill', r11.drQuill);
      r11.quillMember = await makeEntity('Quill', r11.quill);

      // No gendered name: neutral and untitled names merge as before.
      r11.drPellowDot = await makeAuthority('Dr. Pellow');
      r11.drPellow = await makeAuthority('Dr Pellow');
      r11.drPellowDotMembers = [
        await makeEntity('Dr. Pellow', r11.drPellowDot),
        await makeEntity('Dr. Pellow', r11.drPellowDot)
      ];
      r11.drPellowMember = await makeEntity('Dr Pellow', r11.drPellow);
    });

    it('the preview merges only the same-class names and lists the neutral and untitled ones for a curator', async () => {
      const { planRepair } = require('../../utils/authority-repair');
      const plan = await planRepair();
      const groups = plan.samples.mergeGroups.map((g) => ({
        survivor: g.survivor.id,
        merged: g.merged.map((a) => a.id)
      }));
      expect(groups).toEqual([
        { survivor: r11.mrsQuillDot, merged: [r11.mrsQuill] },
        { survivor: r11.drPellowDot, merged: [r11.drPellow] }
      ]);

      // Plan Step 44: `female` became `femaleMarried` (Mrs), changed on purpose.
      const quillSplit = plan.samples.splitGroups.find((g) => g.femaleMarried.some((a) => a.id === r11.mrsQuillDot));
      expect(quillSplit).toBeTruthy();
      expect(quillSplit.male).toEqual([]);
      expect(quillSplit.femaleMarried.map((a) => a.id)).toEqual([r11.mrsQuillDot, r11.mrsQuill]);
      expect(quillSplit.femaleUnmarried).toEqual([]);
      expect(quillSplit.leftForCurator.map((a) => a.id)).toEqual([r11.drQuill, r11.quill]);

      const res = await adminAgent.get(REPAIR_PATH).expect(200);
      expect(res.text).toMatch(/Dr Quill/);
      expect(res.text).toMatch(/left for a curator/i);
    });

    it('the apply leaves "Dr Quill" and "Quill" alone and still merges the neutral-only group', async () => {
      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      expect(res.headers.location).toMatch(/repair\?applied=1/);

      const remaining = (await db.allAsync('SELECT id FROM authorities')).map((r) => Number(r.id));
      expect(remaining).not.toContain(r11.mrsQuill);
      for (const id of [...r11.mrsQuillDotMembers, r11.mrsQuillMember]) {
        expect(await authorityOf(id)).toBe(r11.mrsQuillDot);
      }
      expect(remaining).toContain(r11.drQuill);
      expect(remaining).toContain(r11.quill);
      expect(await authorityOf(r11.drQuillMember)).toBe(r11.drQuill);
      expect(await authorityOf(r11.quillMember)).toBe(r11.quill);

      expect(remaining).not.toContain(r11.drPellow);
      expect(await authorityOf(r11.drPellowMember)).toBe(r11.drPellowDot);
    });
  });

  // Review R-12: classifyHonorific read only the leading token, so "Mr. and
  // Mrs. Ward" counted as male and "Ward, Mrs." as untitled. Review R-18
  // narrowed the fix: a couple is ambiguous, left for a curator and never
  // merged into any group, even one with no gendered name; an inverted name
  // takes the class of its title after the comma, so "Tarrant, Mr." merges
  // with "Mr. Tarrant" and "Tarrant, Mrs." stays apart from both. Under R-12
  // and R-17 the three inverted names here were pinned as ambiguous; the
  // expectations below changed on purpose (FR10.2, FR4.1a;
  // docs/knowledge-graph-design.md "Authority repair").
  describe('couple names are ambiguous, inverted names take their title (review R-12, R-18)', () => {
    const r12 = {};

    async function authorityOf(entityId) {
      return Number((await db.getAsync('SELECT authority_id FROM entities WHERE id = ?', [entityId])).authority_id);
    }

    beforeAll(async () => {
      // One normalized group ("tarrant"): the couple would otherwise join the
      // male name; the inverted names split by their title.
      r12.mrTarrant = await makeAuthority('Mr. Tarrant');
      r12.mrTarrantMembers = [
        await makeEntity('Mr. Tarrant', r12.mrTarrant),
        await makeEntity('Mr. Tarrant', r12.mrTarrant)
      ];
      r12.coupleAmp = await makeAuthority('Mr & Mrs Tarrant');
      r12.invertedMrs = await makeAuthority('Tarrant, Mrs.');
      r12.invertedMr = await makeAuthority('Tarrant, Mr.');
      r12.coupleAmpMember = await makeEntity('Mr & Mrs Tarrant', r12.coupleAmp);
      r12.invertedMrsMember = await makeEntity('Tarrant, Mrs.', r12.invertedMrs);
      r12.invertedMrMember = await makeEntity('Tarrant, Mr.', r12.invertedMr);

      // A group of two couple names ("and tarrant"), both read as male today.
      r12.coupleAnd = await makeAuthority('Mr. and Mrs. Tarrant');
      r12.coupleAndBare = await makeAuthority('Mr and Mrs Tarrant');
      r12.coupleAndMember = await makeEntity('Mr. and Mrs. Tarrant', r12.coupleAnd);
      r12.coupleAndBareMember = await makeEntity('Mr and Mrs Tarrant', r12.coupleAndBare);

      // A group ("voss") of an untitled name and an inverted female one: the
      // untitled name is left for a curator (review R-11), so neither merges.
      r12.voss = await makeAuthority('Voss');
      r12.vossMembers = [await makeEntity('Voss', r12.voss), await makeEntity('Voss', r12.voss)];
      r12.invertedVoss = await makeAuthority('Voss, Mrs.');
      r12.invertedVossMember = await makeEntity('Voss, Mrs.', r12.invertedVoss);
    });

    function ambiguousIds(plan) {
      return plan.samples.splitGroups.flatMap((g) => (g.ambiguous || []).map((a) => a.id)).sort((x, y) => x - y);
    }

    it('the preview merges no couple, lists the couples as ambiguous and merges the inverted male name by its title', async () => {
      const { planRepair } = require('../../utils/authority-repair');
      const plan = await planRepair();
      const touched = new Set(plan.samples.mergeGroups.flatMap((g) => [g.survivor.id, ...g.merged.map((a) => a.id)]));
      for (const id of [r12.coupleAmp, r12.invertedMrs, r12.coupleAnd, r12.coupleAndBare, r12.invertedVoss, r12.voss]) {
        expect(touched.has(id)).toBe(false);
      }
      expect(plan.samples.mergeGroups).toContainEqual(expect.objectContaining({
        survivor: expect.objectContaining({ id: r12.mrTarrant }),
        merged: [expect.objectContaining({ id: r12.invertedMr })]
      }));
      expect(ambiguousIds(plan)).toEqual(
        [r12.coupleAmp, r12.coupleAnd, r12.coupleAndBare].sort((x, y) => x - y)
      );
      expect(plan.counts.ambiguousNames).toBe(3);

      const tarrantSplit = plan.samples.splitGroups.find((g) => g.ambiguous.some((a) => a.id === r12.coupleAmp));
      expect(tarrantSplit.male.map((a) => a.id).sort((x, y) => x - y)).toEqual([r12.mrTarrant, r12.invertedMr].sort((x, y) => x - y));
      // Plan Step 44: `female` became `femaleMarried` ("Tarrant, Mrs."), changed on purpose.
      expect(tarrantSplit.femaleMarried.map((a) => a.id)).toEqual([r12.invertedMrs]);

      const res = await adminAgent.get(REPAIR_PATH).expect(200);
      expect(res.text).toMatch(/ambiguous/i);
      expect(res.text).toContain('Mr &amp; Mrs Tarrant');
      expect(res.text).toContain('Tarrant, Mrs.');
      expect(res.text).toContain('Mr. and Mrs. Tarrant');
    });

    it('the apply leaves every couple on its own authority and merges only the inverted male name', async () => {
      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      expect(res.headers.location).toMatch(/repair\?applied=1/);

      for (const [authorityId, memberId] of [
        [r12.coupleAmp, r12.coupleAmpMember],
        [r12.invertedMrs, r12.invertedMrsMember],
        [r12.coupleAnd, r12.coupleAndMember],
        [r12.coupleAndBare, r12.coupleAndBareMember],
        [r12.invertedVoss, r12.invertedVossMember]
      ]) {
        expect(await authorityOf(memberId)).toBe(authorityId);
      }
      expect(await authorityOf(r12.invertedMrMember)).toBe(r12.mrTarrant);
      for (const id of r12.mrTarrantMembers) expect(await authorityOf(id)).toBe(r12.mrTarrant);
      for (const id of r12.vossMembers) expect(await authorityOf(id)).toBe(r12.voss);
    });
  });

  // Review R-16: the split leaves untitled, neutral and ambiguous names for a
  // curator and only counted them, so an admin could not see which
  // duplicates the repair did not resolve. The preview now lists them per
  // split group, each with its authority id, member count and a link, with
  // the total (capped at 500 rows on the page) (FR10.1, FR10.2;
  // docs/knowledge-graph-design.md "Authority repair").
  describe('the preview lists the curator work (review R-16)', () => {
    const r16 = {};

    beforeAll(async () => {
      r16.mrsHollis = await makeAuthority('Mrs. Hollis');
      r16.hollis = await makeAuthority('Hollis');
      // Review R-18: this was the inverted "Hollis, Mr.", ambiguous under
      // R-17; an inverted name now takes its title's class (male), so the
      // ambiguous row is a couple instead, changed on purpose.
      r16.coupleHollis = await makeAuthority('Mr & Mrs Hollis');
      await makeEntity('Mrs. Hollis', r16.mrsHollis);
      await makeEntity('Mrs. Hollis', r16.mrsHollis);
      for (let i = 0; i < 3; i += 1) await makeEntity('Hollis', r16.hollis);
      await makeEntity('Mr & Mrs Hollis', r16.coupleHollis);
    });

    function curatorRows(plan) {
      return plan.curatorWork.groups.flatMap((g) => g.names.map((n) => ({ ...n, group: g })));
    }

    it('planRepair returns every name left for a curator, per split group, with member counts and the total', async () => {
      const { planRepair } = require('../../utils/authority-repair');
      const plan = await planRepair();

      expect(plan.curatorWork.total).toBe(plan.counts.leftForCurator);
      expect(plan.curatorWork.shown).toBe(plan.curatorWork.total);
      expect(plan.curatorWork.truncated).toBe(false);

      const hollisGroup = plan.curatorWork.groups.find((g) => g.names.some((n) => n.id === r16.hollis));
      expect(hollisGroup).toBeTruthy();
      expect(hollisGroup.authorityType).toBe('person');
      expect(hollisGroup.gendered.map((a) => a.id)).toEqual([r16.mrsHollis]);
      expect(hollisGroup.names).toEqual([
        expect.objectContaining({ id: r16.hollis, canonical_name: 'Hollis', member_count: 3, reason: 'untitled_or_neutral' }),
        expect.objectContaining({ id: r16.coupleHollis, canonical_name: 'Mr & Mrs Hollis', member_count: 1, reason: 'ambiguous' })
      ]);

      // Not only samples: every split group's curator names are listed.
      const listed = curatorRows(plan).map((r) => r.id);
      expect(new Set(listed).size).toBe(listed.length);
      expect(listed).toHaveLength(plan.counts.leftForCurator);
      expect(plan.counts.leftForCurator).toBeGreaterThan(2);
    });

    it('caps the list and reports the total when there are more names than the cap', async () => {
      const { planRepair } = require('../../utils/authority-repair');
      const plan = await planRepair({ curatorWorkLimit: 2 });
      expect(plan.curatorWork.shown).toBe(2);
      expect(curatorRows(plan)).toHaveLength(2);
      expect(plan.curatorWork.total).toBe(plan.counts.leftForCurator);
      expect(plan.curatorWork.truncated).toBe(true);
    });

    it('the preview page renders the "Left for a curator" section with links, member counts and the total', async () => {
      const { planRepair } = require('../../utils/authority-repair');
      const plan = await planRepair();
      const res = await adminAgent.get(REPAIR_PATH).expect(200);
      expect(res.text).toMatch(/<h2 id="repair-curator-heading">Left for a curator<\/h2>/);
      expect(res.text).toMatch(new RegExp(`${plan.curatorWork.total} names? left for a curator`, 'i'));
      expect(res.text).toMatch(new RegExp(
        `<a href="/admin/knowledge/authorities/${r16.hollis}">Hollis</a> \\(#${r16.hollis}, 3 members\\)`
      ));
      expect(res.text).toMatch(new RegExp(
        `<a href="/admin/knowledge/authorities/${r16.coupleHollis}">Mr &amp; Mrs Hollis</a> \\(#${r16.coupleHollis}, 1 member, ambiguous\\)`
      ));
    });
  });

  // Review R-19: the curator list gave no sign that two names left for a
  // curator are the same name written the same way (case and punctuation
  // aside), so harmless duplicates swelled it. Such names are now marked
  // "exact duplicate", listed next to each other, and counted (FR10.1;
  // docs/knowledge-graph-design.md "Authority repair").
  describe('the curator list marks exact duplicates (review R-19)', () => {
    const r19 = {};

    beforeAll(async () => {
      // One normalized group ("brackley"), created in interleaved id order so
      // the grouping is visible: two untitled "Brackley" names, a neutral
      // "Dr. Brackley" that duplicates nothing, and two identical couples.
      r19.mrsBrackley = await makeAuthority('Mrs. Brackley');
      r19.bare = await makeAuthority('Brackley');
      r19.dr = await makeAuthority('Dr. Brackley');
      r19.coupleOne = await makeAuthority('Mr & Mrs Brackley');
      r19.bareDot = await makeAuthority('Brackley.');
      r19.coupleTwo = await makeAuthority('Mr & Mrs Brackley');
      for (const id of [r19.mrsBrackley, r19.bare, r19.dr, r19.coupleOne, r19.bareDot, r19.coupleTwo]) {
        await makeEntity('Brackley member', id);
      }
    });

    function brackleyGroup(plan) {
      return plan.curatorWork.groups.find((g) => g.names.some((n) => n.id === r19.bare));
    }

    it('planRepair marks exact duplicates, lists each set together and counts them', async () => {
      const { planRepair } = require('../../utils/authority-repair');
      const plan = await planRepair();
      const group = brackleyGroup(plan);
      expect(group).toBeTruthy();
      expect(group.names.map((n) => [n.id, n.exactDuplicate])).toEqual([
        [r19.bare, true],
        [r19.bareDot, true],
        [r19.dr, false],
        [r19.coupleOne, true],
        [r19.coupleTwo, true]
      ]);
      expect(group.exactDuplicates).toBe(4);

      const flagged = plan.curatorWork.groups.reduce((n, g) => n + g.names.filter((x) => x.exactDuplicate).length, 0);
      expect(plan.curatorWork.truncated).toBe(false);
      expect(plan.curatorWork.exactDuplicates).toBe(flagged);
      expect(plan.curatorWork.exactDuplicates).toBeGreaterThanOrEqual(4);
    });

    it('the preview page shows the marker and the count', async () => {
      const { planRepair } = require('../../utils/authority-repair');
      const plan = await planRepair();
      const res = await adminAgent.get(REPAIR_PATH).expect(200);
      expect(res.text).toMatch(new RegExp(`${plan.curatorWork.exactDuplicates} of them (is an exact duplicate|are exact duplicates)`));
      expect(res.text).toMatch(new RegExp(
        `<a href="/admin/knowledge/authorities/${r19.bare}">Brackley</a> \\(#${r19.bare}, 1 member, exact duplicate\\)`
      ));
      expect(res.text).toMatch(new RegExp(
        `<a href="/admin/knowledge/authorities/${r19.coupleTwo}">Mr &amp; Mrs Brackley</a> \\(#${r19.coupleTwo}, 1 member, ambiguous, exact duplicate\\)`
      ));
      expect(res.text).toMatch(new RegExp(
        `<a href="/admin/knowledge/authorities/${r19.dr}">Dr\\. Brackley</a> \\(#${r19.dr}, 1 member\\)`
      ));
    });
  });

  // Plan Step 44 (v115 repair preview): the female class held Mrs, Miss and
  // Ms together, so the repair merged "Miss Pope" (x2) with "Mrs. Pope" and
  // "Mrs Pope", and "Miss McKenzie" with "Mrs. McKenzie", who in this corpus
  // are often different women (a daughter and her mother). Married (Mrs, Mme,
  // Madame; Lady until review R-22 made it ambiguous) and unmarried (Miss, Mlle) female names are now different
  // classes; a Ms or Madam name is ambiguous and left for a curator in any
  // group (FR10.2, FR4.1a, NFR3; docs/knowledge-graph-design.md "Authority
  // repair").
  describe('Miss and Mrs names are kept apart; Ms is ambiguous (plan Step 44)', () => {
    const s44 = {};

    async function authorityOf(entityId) {
      return Number((await db.getAsync('SELECT authority_id FROM entities WHERE id = ?', [entityId])).authority_id);
    }

    async function withMembers(name, count) {
      const id = await makeAuthority(name);
      const members = [];
      for (let i = 0; i < count; i += 1) members.push(await makeEntity(name, id));
      return { id, members };
    }

    beforeAll(async () => {
      // One normalized group ("pope"), the preview's shape plus a male pair,
      // an untitled and a neutral name.
      s44.mrsPopeDot = await withMembers('Mrs. Pope', 2);
      s44.mrsPope = await withMembers('Mrs Pope', 1);
      s44.missPopeA = await withMembers('Miss Pope', 2);
      s44.missPopeB = await withMembers('Miss Pope', 1);
      s44.msPope = await withMembers('Ms Pope', 1);
      s44.pope = await withMembers('Pope', 1);
      s44.drPope = await withMembers('Dr. Pope', 1);
      s44.mrPopeDot = await withMembers('Mr. Pope', 2);
      s44.mrPope = await withMembers('Mr Pope', 1);
      // A group ("mckenzie") of one Miss and one Mrs name, and nothing else.
      s44.missMcKenzie = await withMembers('Miss McKenzie', 1);
      s44.mrsMcKenzie = await withMembers('Mrs. McKenzie', 3);
      // An inverted Miss name takes its title's class and merges with Miss.
      s44.missLoftus = await withMembers('Miss Loftus', 2);
      s44.invertedMissLoftus = await withMembers('Loftus, Miss', 1);
      s44.mrsLoftus = await withMembers('Mrs Loftus', 1);
    });

    function groupsOf(plan) {
      return plan.samples.mergeGroups.map((g) => ({ survivor: g.survivor.id, merged: g.merged.map((a) => a.id) }));
    }

    function splitContaining(plan, authorityId) {
      return plan.samples.splitGroups.find((g) => [
        ...g.male, ...g.femaleMarried, ...g.femaleUnmarried, ...g.leftForCurator, ...g.ambiguous
      ].some((a) => a.id === authorityId));
    }

    const ids = (list) => list.map((a) => a.id);

    it('the preview merges Mrs with Mrs, Miss with Miss and Mr with Mr, and never Miss with Mrs', async () => {
      const { planRepair } = require('../../utils/authority-repair');
      const plan = await planRepair();
      expect(groupsOf(plan)).toEqual([
        { survivor: s44.mrsPopeDot.id, merged: [s44.mrsPope.id] },
        { survivor: s44.missPopeA.id, merged: [s44.missPopeB.id] },
        { survivor: s44.mrPopeDot.id, merged: [s44.mrPope.id] },
        { survivor: s44.missLoftus.id, merged: [s44.invertedMissLoftus.id] }
      ]);

      const pope = splitContaining(plan, s44.mrsPopeDot.id);
      expect(ids(pope.male)).toEqual([s44.mrPopeDot.id, s44.mrPope.id]);
      expect(ids(pope.femaleMarried)).toEqual([s44.mrsPopeDot.id, s44.mrsPope.id]);
      expect(ids(pope.femaleUnmarried)).toEqual([s44.missPopeA.id, s44.missPopeB.id]);
      expect(ids(pope.leftForCurator)).toEqual([s44.pope.id, s44.drPope.id]);
      expect(ids(pope.ambiguous)).toEqual([s44.msPope.id]);

      const mckenzie = splitContaining(plan, s44.missMcKenzie.id);
      expect(ids(mckenzie.femaleMarried)).toEqual([s44.mrsMcKenzie.id]);
      expect(ids(mckenzie.femaleUnmarried)).toEqual([s44.missMcKenzie.id]);
      expect(mckenzie.leftForCurator).toEqual([]);
      expect(mckenzie.ambiguous).toEqual([]);

      const loftus = splitContaining(plan, s44.mrsLoftus.id);
      expect(ids(loftus.femaleUnmarried)).toEqual([s44.missLoftus.id, s44.invertedMissLoftus.id]);
      expect(ids(loftus.femaleMarried)).toEqual([s44.mrsLoftus.id]);

      const res = await adminAgent.get(REPAIR_PATH).expect(200);
      expect(res.text).toMatch(/married female:/);
      expect(res.text).toMatch(/unmarried female:/);
      expect(res.text).toMatch(/Miss.{0,40}Mrs.{0,80}never merge/);
      expect(res.text).toMatch(/Ms/);
    });

    it('the apply never merges a Miss and a Mrs name and leaves Ms, untitled and neutral names alone', async () => {
      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      expect(res.headers.location).toMatch(/repair\?applied=1/);

      const expectOn = async (group, authorityId) => {
        for (const id of group.members) expect(await authorityOf(id)).toBe(authorityId);
      };
      await expectOn(s44.mrsPopeDot, s44.mrsPopeDot.id);
      await expectOn(s44.mrsPope, s44.mrsPopeDot.id);
      await expectOn(s44.missPopeA, s44.missPopeA.id);
      await expectOn(s44.missPopeB, s44.missPopeA.id);
      await expectOn(s44.mrPopeDot, s44.mrPopeDot.id);
      await expectOn(s44.mrPope, s44.mrPopeDot.id);
      for (const group of [s44.msPope, s44.pope, s44.drPope, s44.missMcKenzie, s44.mrsMcKenzie, s44.mrsLoftus]) {
        await expectOn(group, group.id);
      }
      await expectOn(s44.invertedMissLoftus, s44.missLoftus.id);

      const remaining = (await db.allAsync('SELECT id FROM authorities')).map((r) => Number(r.id));
      for (const group of [s44.msPope, s44.pope, s44.drPope, s44.missMcKenzie, s44.mrsMcKenzie, s44.mrsLoftus]) {
        expect(remaining).toContain(group.id);
      }
    });

    it('a second apply leaves the split names as they are (FR10.6)', async () => {
      const before = await snapshot();
      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      expect(res.headers.location).toMatch(/applied=1/);
      expect(await snapshot()).toEqual(before);
    });
  });

  // Review R-22 (plan Step 46): Step 44 filed "Lady" as married, so the repair
  // merged "Lady Fenwick" into "Mrs. Fenwick". In a 19th-century corpus "Lady"
  // is a knight's wife ("Lady Fenwick") or a peer's daughter, often unmarried
  // ("Lady Mary Fenwick"), so a Lady name is ambiguous: left for a curator in
  // any group, never merged, not even with an identical Lady name (FR10.2,
  // FR4.1a, NFR3; docs/knowledge-graph-design.md "Authority repair").
  describe('a Lady name is ambiguous and left for a curator (review R-22)', () => {
    const s46 = {};

    async function authorityOf(entityId) {
      return Number((await db.getAsync('SELECT authority_id FROM entities WHERE id = ?', [entityId])).authority_id);
    }

    async function withMembers(name, count) {
      const id = await makeAuthority(name);
      const members = [];
      for (let i = 0; i < count; i += 1) members.push(await makeEntity(name, id));
      return { id, members };
    }

    beforeAll(async () => {
      // One normalized group ("fenwick"): two Mrs names, two identical Lady
      // names and a Miss name.
      s46.mrsFenwickDot = await withMembers('Mrs. Fenwick', 2);
      s46.mrsFenwick = await withMembers('Mrs Fenwick', 1);
      s46.ladyFenwickA = await withMembers('Lady Fenwick', 2);
      s46.ladyFenwickB = await withMembers('Lady Fenwick', 1);
      s46.missFenwick = await withMembers('Miss Fenwick', 1);
      // A group ("fenshaw") of two identical Lady names and nothing else.
      s46.ladyFenshawA = await withMembers('Lady Fenshaw', 1);
      s46.ladyFenshawB = await withMembers('Lady Fenshaw', 1);
    });

    const ids = (list) => list.map((a) => a.id);

    function splitContaining(plan, authorityId) {
      return plan.samples.splitGroups.find((g) => [
        ...g.male, ...g.femaleMarried, ...g.femaleUnmarried, ...g.leftForCurator, ...g.ambiguous
      ].some((a) => a.id === authorityId));
    }

    function mergedIds(plan) {
      return plan.samples.mergeGroups.flatMap((g) => [g.survivor.id, ...g.merged.map((a) => a.id)]);
    }

    it('the preview merges the Mrs names only and lists every Lady name as ambiguous', async () => {
      const { planRepair } = require('../../utils/authority-repair');
      const plan = await planRepair();
      const merged = mergedIds(plan);
      for (const lady of [s46.ladyFenwickA, s46.ladyFenwickB, s46.ladyFenshawA, s46.ladyFenshawB]) {
        expect(merged).not.toContain(lady.id);
      }
      expect(plan.samples.mergeGroups).toContainEqual(expect.objectContaining({
        survivor: expect.objectContaining({ id: s46.mrsFenwickDot.id }),
        merged: [expect.objectContaining({ id: s46.mrsFenwick.id })]
      }));

      const fenwick = splitContaining(plan, s46.mrsFenwickDot.id);
      expect(ids(fenwick.femaleMarried)).toEqual([s46.mrsFenwickDot.id, s46.mrsFenwick.id]);
      expect(ids(fenwick.femaleUnmarried)).toEqual([s46.missFenwick.id]);
      expect(ids(fenwick.ambiguous)).toEqual([s46.ladyFenwickA.id, s46.ladyFenwickB.id]);
    });

    it('the apply merges neither a Lady name into a Mrs name nor two identical Lady names', async () => {
      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      expect(res.headers.location).toMatch(/repair\?applied=1/);

      for (const group of [s46.ladyFenwickA, s46.ladyFenwickB, s46.ladyFenshawA, s46.ladyFenshawB, s46.missFenwick, s46.mrsFenwickDot]) {
        for (const id of group.members) expect(await authorityOf(id)).toBe(group.id);
      }
      for (const id of s46.mrsFenwick.members) expect(await authorityOf(id)).toBe(s46.mrsFenwickDot.id);
    });
  });

  // Review R-23 (plan Step 47): an ambiguous name is compatible with no name,
  // not even an identical one, so two "Ms Pope" or two "Lady Fenshaw"
  // authorities are never merged; the preview says so in its rule text
  // (docs/knowledge-graph-design.md "Compatible names", "Authority repair").
  it('the preview says an ambiguous name is left for a curator even beside an identical name (review R-23)', async () => {
    const res = await adminAgent.get(REPAIR_PATH).expect(200);
    expect(res.text).toContain(
      'An ambiguous name is never linked or merged automatically, not even with an identical name, and is left for a curator.'
    );
  });

  // Production incident 2027-01-01: the delete step failed on a Turso
  // `SERVER_ERROR: Server returned HTTP status 429` after 68 s and the request
  // returned a 500, rolling back the delete and relabel steps. The repair now
  // retries transient errors with the worker's backoff (1s, 2s, 4s, 8s;
  // FR9.1), one transaction per merge group and per chunk of 200 deletes or
  // relabels, renewing its lease between them (FR10.1, FR10.6; review R-10).
  describe('transient database errors (FR10.6, FR9.1)', () => {
    const RETRY_DELAYS = [1000, 2000, 4000, 8000];
    let seq = 0;

    function turso429() {
      return Object.assign(new Error('SERVER_ERROR: Server returned HTTP status 429'), {
        name: 'LibsqlError', code: 'SERVER_ERROR'
      });
    }

    // Runs the retry backoff without the real wait and records each delay.
    // Review R-15: spies on the `sleep` export withTransientRetry calls, so
    // only the backoff sleeps are recorded; the earlier spy on global
    // setTimeout matched any 1, 2, 4 or 8 s timer in the process.
    function recordRetryDelays() {
      const delays = [];
      const runtime = require('../../utils/worker-runtime');
      jest.spyOn(runtime, 'sleep').mockImplementation(async (ms) => {
        delays.push(ms);
      });
      return delays;
    }

    // Review R-15: an unrelated 1000 ms timer alive during the apply (as
    // sql.js, session or rate-limit timers can be) must not count as a retry
    // backoff. Started inside the retry tests so they prove it; the caller
    // clears it.
    function startUnrelatedTimer() {
      return setTimeout(() => {}, 1000);
    }

    // Fails the statements whose SQL matches, as Turso does under load.
    function failStatements(pattern, shouldFail) {
      const realRun = db.runAsync;
      let matched = 0;
      return jest.spyOn(db, 'runAsync').mockImplementation(async (sql, params) => {
        if (pattern.test(sql)) {
          matched += 1;
          if (shouldFail(matched)) throw turso429();
        }
        return realRun.call(db, sql, params);
      });
    }

    // One duplicate group, one unused authority and `rejectedCount`
    // reviewer-less rejections: work for every kind the apply chunks.
    async function seedWork({ rejectedCount = 1 } = {}) {
      seq += 1;
      const tag = ['Alder', 'Birch', 'Cedar', 'Damson', 'Elder', 'Fennel', 'Gorse', 'Hazel'][seq - 1];
      const work = {};
      work.keep = await makeAuthority(`Nora ${tag}ton`);
      work.dup = await makeAuthority(`Nora ${tag}ton.`);
      work.keepMembers = [await makeEntity(`Nora ${tag}ton`, work.keep), await makeEntity(`N. ${tag}ton`, work.keep)];
      work.dupMember = await makeEntity(`Nora ${tag}ton.`, work.dup);
      work.unused = await makeAuthority(`Unused ${tag} Orphan`);
      work.rejected = [];
      await db.withTransactionAsync(async () => {
        for (let i = 0; i < rejectedCount; i += 1) {
          const entityId = Number((await db.runAsync(
            "INSERT INTO entities (entity_type, canonical_name) VALUES ('person', ?)", [`Churn ${tag} ${i}`]
          )).lastInsertRowid);
          work.rejected.push(await insertSuggestion(entityId, work.keep, 'rejected'));
        }
      });
      return work;
    }

    async function expectRepaired(work, { relabeled = work.rejected.length } = {}) {
      const remaining = (await db.allAsync('SELECT id FROM authorities')).map((r) => Number(r.id));
      expect(remaining).toContain(work.keep);
      expect(remaining).not.toContain(work.dup);
      expect(remaining).not.toContain(work.unused);
      expect(Number((await db.getAsync('SELECT authority_id FROM entities WHERE id = ?', [work.dupMember])).authority_id)).toBe(work.keep);
      const superseded = await db.getAsync(
        `SELECT COUNT(*) AS n FROM authority_link_suggestions WHERE status = 'superseded' AND id IN (${work.rejected.map(() => '?').join(', ')})`,
        work.rejected
      );
      expect(Number(superseded.n)).toBe(relabeled);
    }

    async function leaseValue() {
      const row = await db.getAsync("SELECT value FROM settings WHERE key = 'authority_repair_lease'");
      return row ? row.value : null;
    }

    describe.each([
      ['a merge group', () => {
        const curationActions = require('../../utils/knowledge-curation-actions');
        jest.spyOn(curationActions, 'mergeAuthorities').mockRejectedValueOnce(turso429());
      }],
      ['a delete chunk', () => failStatements(/DELETE FROM authorities/, (n) => n === 1)],
      ['a relabel chunk', () => failStatements(/SET status = 'superseded'/, (n) => n === 1)]
    ])('a 429 on the first attempt of %s', (_label, inject) => {
      it('is retried after 1 s and the apply completes', async () => {
        const work = await seedWork();
        const delays = recordRetryDelays();
        const unrelated = startUnrelatedTimer();
        inject();
        let res;
        try {
          res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
        } finally {
          clearTimeout(unrelated);
        }
        expect(res.headers.location).toMatch(/repair\?applied=1/);
        expect(delays).toEqual([1000]);
        await expectRepaired(work);
        expect(await leaseValue()).toBeFalsy();
      });
    });

    it('a persistent 429 stops the apply, keeps what committed and releases the lease; a second apply finishes the rest', async () => {
      // 201 rejections make two relabel chunks (200 + 1); the second always fails.
      const work = await seedWork({ rejectedCount: 201 });
      const delays = recordRetryDelays();
      const unrelated = startUnrelatedTimer();
      const renew = jest.spyOn(db.authoritySuggestionJobsAsync, 'renewRepairLease');
      failStatements(/SET status = 'superseded'/, (n) => n > 1);

      try {
        await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      } finally {
        clearTimeout(unrelated);
      }

      // Five attempts on the failing chunk, with the full backoff between them.
      expect(delays).toEqual(RETRY_DELAYS);
      // The merge, the delete and the first relabel chunk committed.
      await expectRepaired(work, { relabeled: 200 });
      // Renewed between units: merge -> delete -> relabel chunk 1 -> chunk 2.
      expect(renew.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(await leaseValue()).toBeFalsy();

      jest.restoreAllMocks();
      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
      expect(res.headers.location).toMatch(/repair\?applied=1/);
      await expectRepaired(work);
    });

    // Incident 2027-01-01: the failed apply showed the admin a bare 500 while
    // the merges it had committed stayed. A failed apply now returns to the
    // preview saying what happened, logs the error and audits the partial
    // counts (FR10.1; docs/ui-template-standards.md).
    it('a failed apply redirects to the preview explaining it stopped partway, logs the error and audits the partial counts', async () => {
      await seedWork({ rejectedCount: 201 });
      recordRetryDelays();
      failStatements(/SET status = 'superseded'/, (n) => n > 1);
      const logger = require('../../utils/logger');
      const errorLog = jest.spyOn(logger, 'error');
      const auditSpy = jest.spyOn(audit, 'log');

      const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });

      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(/\/admin\/knowledge\/authorities\/repair\?/);
      expect(res.headers.location).not.toMatch(/applied=1/);
      const message = redirectError(res);
      expect(message).toMatch(/stopped partway/i);
      expect(message).toMatch(/what finished is kept/i);
      expect(message).toMatch(/apply the repair again to finish the rest/i);

      expect(errorLog).toHaveBeenCalledWith(
        'authority-repair',
        expect.stringMatching(/stopped partway/i),
        expect.objectContaining({ error: expect.stringMatching(/429/) })
      );

      const events = repairAuditCalls(auditSpy);
      expect(events).toHaveLength(1);
      expect(events[0][1]).toMatchObject({
        completed: false,
        mergedAuthorities: 1,
        deletedAuthorities: 1,
        relabeledSuggestions: 200
      });

      // The preview shows the message.
      jest.restoreAllMocks();
      const preview = await adminAgent.get(res.headers.location).expect(200);
      expect(preview.text).toMatch(/stopped partway/i);

      // Finish the rest so later tests start clean.
      await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
    });

    // Review R-13: every stop read "stopped partway because of a database
    // error", although a lost lease is not a database error (it means jobs may
    // have been allowed to run) and a failed plan changed nothing; the message
    // also left out the groups that could not be merged. Each stop now says
    // what happened, and the audit event carries `completed: false` and a
    // `reason` (FR10.1; docs/background-jobs.md "The repair's retry and
    // chunking").
    describe('stop reasons (review R-13)', () => {
      it('a lost lease stops the apply with its own message and reason `lease_lost`', async () => {
        const work = await seedWork();
        jest.spyOn(db.authoritySuggestionJobsAsync, 'renewRepairLease').mockResolvedValueOnce(null);
        const auditSpy = jest.spyOn(audit, 'log');

        const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });

        expect(res.headers.location).not.toMatch(/applied=1/);
        const message = redirectError(res);
        expect(message).toMatch(/lost its lock/i);
        expect(message).toMatch(/suggestion job may have started/i);
        expect(message).toContain('/admin/jobs');
        expect(message).toMatch(/apply the repair again when no suggestion job is running/i);
        expect(message).not.toMatch(/database error/i);

        const events = repairAuditCalls(auditSpy);
        expect(events).toHaveLength(1);
        expect(events[0][1]).toMatchObject({ completed: false, reason: 'lease_lost', mergedAuthorities: 1 });

        // The merge before the lost lease stays; applying again finishes the rest.
        jest.restoreAllMocks();
        const again = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
        expect(again.headers.location).toMatch(/applied=1/);
        await expectRepaired(work);
      });

      it('a database error after a merge error names the groups that could not be merged, with reason `database_error`', async () => {
        const work = await seedWork();
        recordRetryDelays();
        const curationActions = require('../../utils/knowledge-curation-actions');
        jest.spyOn(curationActions, 'mergeAuthorities').mockResolvedValueOnce({ ok: false, error: 'merge refused' });
        failStatements(/SET status = 'superseded'/, () => true);
        const auditSpy = jest.spyOn(audit, 'log');

        const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });

        const message = redirectError(res);
        expect(message).toMatch(/stopped partway because of a database error/i);
        expect(message).toMatch(/1 duplicate group could not be merged/i);
        expect(message).toMatch(/apply the repair again to finish the rest/i);

        const events = repairAuditCalls(auditSpy);
        expect(events).toHaveLength(1);
        expect(events[0][1]).toMatchObject({ completed: false, reason: 'database_error', mergedAuthorities: 0 });
        expect(events[0][1].mergeErrors).toHaveLength(1);

        jest.restoreAllMocks();
        await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });
        await expectRepaired(work);
      });

      it('a failed plan changes nothing, says so, and audits reason `plan_failed`', async () => {
        const realAll = db.allAsync;
        jest.spyOn(db, 'allAsync').mockImplementation(async (sql, params) => {
          if (/AS member_count/.test(sql)) throw new Error('plan query exploded');
          return realAll.call(db, sql, params);
        });
        const before = await snapshot();
        const auditSpy = jest.spyOn(audit, 'log');

        const res = await adminAgent.post(REPAIR_PATH).type('form').send({ _csrf: await freshToken(adminAgent) });

        expect(res.status).toBe(302);
        const message = redirectError(res);
        expect(message).toMatch(/could not plan/i);
        expect(message).toMatch(/nothing was changed/i);
        expect(message).not.toMatch(/stopped partway/i);
        expect(await snapshot()).toEqual(before);

        const events = repairAuditCalls(auditSpy);
        expect(events).toHaveLength(1);
        expect(events[0][1]).toMatchObject({
          completed: false, reason: 'plan_failed', mergedAuthorities: 0, deletedAuthorities: 0
        });
      });
    });
  });
});
