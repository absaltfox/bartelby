'use strict';

/**
 * Regression tests for #125: collection managers act on their own
 * collection's knowledge pages through manage-scoped routes.
 *
 * Requirements FR1, FR4.2, FR5, FR5.1, FR6, FR7, FR9, NFR1 and NFR3
 * (aidlc intent 261213-manage-workbench-fixes). Every action runs through
 * the real app (`initApp()`), so the `/admin` gate at `server.js` and the
 * manage router's `requireAdminOrManager` + `requireCollectionRole` chain
 * are both exercised (developer-scan F6).
 *
 * Out-of-scope items answer exactly as a nonexistent id would (404), per
 * docs/knowledge-graph-design.md "Relaxed-auth pattern for in-scope POSTs"
 * and docs/development-principles.md "Access predicates fail closed"; a
 * mixed bulk request is refused whole and changes nothing ("Guards must be
 * symmetric").
 */

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret-for-jest-only-32ch';
process.env.DISABLE_BACKGROUND_WORKER = '1';
process.env.DATABASE_DRIVER = 'sqljs';
process.env.STORAGE_DRIVER = 'local';
process.env.BOOTSTRAP_ADMIN_TOKEN = 'test-bootstrap-token-for-jest';

const {
  bootApp,
  createAdminAgent,
  seedWorkbench,
  loginAgent,
  csrfFor
} = require('../helpers/manage-knowledge-fixture');

describe('manage knowledge actions (#125)', () => {
  let db;
  let fx;
  let managerA;
  let managerB;
  let viewerA;
  let adminAgent;
  let tokenA;
  let tokenViewer;
  let auditSpy;
  let A;
  let B;

  const url = (collectionId, suffix) => `/manage/collections/${collectionId}/knowledge${suffix}`;

  async function citationStatus(id) {
    const row = await db.getAsync('SELECT approval_status FROM citations WHERE id = ?', [id]);
    return row ? row.approval_status : null;
  }

  async function suggestionStatus(id) {
    const row = await db.getAsync('SELECT status FROM authority_link_suggestions WHERE id = ?', [id]);
    return row ? row.status : null;
  }

  function jsonPost(agent, token, path, body) {
    return agent
      .post(path)
      .set('Accept', 'application/json')
      .set('X-CSRF-Token', token)
      .send(body || {});
  }

  function formPost(agent, token, path, body) {
    return agent.post(path).type('form').send({ _csrf: token, ...(body || {}) });
  }

  function lastAuditCall(action) {
    const calls = auditSpy.mock.calls.filter((call) => call[0] === action);
    return calls.length ? calls[calls.length - 1][1] : null;
  }

  function expectManageAudit(action, extra = {}) {
    const payload = lastAuditCall(action);
    expect(payload).not.toBeNull();
    expect(payload).toEqual(expect.objectContaining({ collectionId: A, surface: 'manage', ...extra }));
    expect(payload.actorId).toBeDefined();
  }

  beforeAll(async () => {
    ({ db } = await bootApp());
    const { app } = require('../../server');
    adminAgent = await createAdminAgent(app, 'manageactionsadmin');
    fx = await seedWorkbench(db, { label: 'actions' });
    A = fx.collectionA;
    B = fx.collectionB;

    const mA = await fx.makeUser('mgr-a', [[A, 'manager']]);
    const mB = await fx.makeUser('mgr-b', [[B, 'manager']]);
    const vA = await fx.makeUser('vwr-a', [[A, 'viewer']]);
    managerA = await loginAgent(app, mA.username);
    managerB = await loginAgent(app, mB.username);
    viewerA = await loginAgent(app, vA.username);

    tokenA = await csrfFor(managerA, url(A, '/review-extractions'));
    tokenViewer = await csrfFor(viewerA, '/');
    auditSpy = jest.spyOn(require('../../utils/audit-log'), 'log');
  }, 120_000);

  afterAll(() => {
    if (auditSpy) auditSpy.mockRestore();
  });

  // ── Review (FR1, FR4.2) ──────────────────────────────────────────────────

  describe('review queue actions (FR1)', () => {
    it('confirms an A citation by JSON and returns collection-scoped status counts', async () => {
      const { citationId } = await fx.makeCitation({ doc: 'A' });
      const res = await jsonPost(managerA, tokenA, url(A, `/review-extractions/${citationId}/confirm`), { status: 'pending' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expect.objectContaining({ ok: true, action: 'approved', citationId }));
      expect(res.body.statusCounts).toEqual(expect.objectContaining({
        pending: expect.any(Number),
        approved: expect.any(Number),
        rejected: expect.any(Number)
      }));
      expect(await citationStatus(citationId)).toBe('approved');
      expectManageAudit('manage.citation_confirmed', { citationId });
    });

    it('rejects an A citation by form post and redirects to the manage queue', async () => {
      const { citationId } = await fx.makeCitation({ doc: 'A' });
      const res = await formPost(managerA, tokenA, url(A, `/review-extractions/${citationId}/reject`), { status: 'pending', page: '1' });
      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(new RegExp(`^/manage/collections/${A}/knowledge/review-extractions\\?.*rejected=1`));
      expect(await citationStatus(citationId)).toBe('rejected');
      expectManageAudit('manage.citation_rejected', { citationId });
    });

    it('deletes a pending A citation and refuses to delete an approved one', async () => {
      const pending = await fx.makeCitation({ doc: 'A' });
      const res = await jsonPost(managerA, tokenA, url(A, `/review-extractions/${pending.citationId}/delete`));
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(await citationStatus(pending.citationId)).toBeNull();
      expectManageAudit('manage.citation_deleted', { citationId: pending.citationId });

      const approved = await fx.makeCitation({ doc: 'A', status: 'approved' });
      const refused = await jsonPost(managerA, tokenA, url(A, `/review-extractions/${approved.citationId}/delete`));
      expect(refused.status).toBe(400);
      expect(refused.body.error).toBe('Cannot delete an approved citation.');
      expect(await citationStatus(approved.citationId)).toBe('approved');
    });

    it('treats a citation on a document in A and B as in A', async () => {
      const { citationId } = await fx.makeCitation({ doc: 'AB' });
      const res = await jsonPost(managerA, tokenA, url(A, `/review-extractions/${citationId}/confirm`));
      expect(res.status).toBe(200);
      expect(await citationStatus(citationId)).toBe('approved');
    });

    it('answers not found for a B citation, singly, and leaves it unchanged', async () => {
      const { citationId } = await fx.makeCitation({ doc: 'B' });
      for (const action of ['confirm', 'reject', 'delete']) {
        const res = await jsonPost(managerA, tokenA, url(A, `/review-extractions/${citationId}/${action}`));
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: 'Not found.', code: 'not_found' });
      }
      expect(await citationStatus(citationId)).toBe('pending');
    });

    it('gives an out-of-scope id the same answer as a nonexistent id', async () => {
      const { citationId } = await fx.makeCitation({ doc: 'B' });
      const outOfScope = await jsonPost(managerA, tokenA, url(A, `/review-extractions/${citationId}/confirm`));
      const missing = await jsonPost(managerA, tokenA, url(A, '/review-extractions/99999999/confirm'));
      expect(outOfScope.status).toBe(missing.status);
      expect(outOfScope.body).toEqual(missing.body);
    });

    it('refuses an A id posted under B\'s manage URL (B manager) with not found', async () => {
      const { citationId } = await fx.makeCitation({ doc: 'A' });
      const tokenB = await csrfFor(managerB, url(B, '/review-extractions'));
      const res = await jsonPost(managerB, tokenB, url(B, `/review-extractions/${citationId}/confirm`));
      expect(res.status).toBe(404);
      expect(await citationStatus(citationId)).toBe('pending');
    });

    it('bulk approves, rejects and deletes A citations by JSON', async () => {
      const approve = [await fx.makeCitation(), await fx.makeCitation()].map((c) => c.citationId);
      const reject = [await fx.makeCitation(), await fx.makeCitation()].map((c) => c.citationId);
      const del = [await fx.makeCitation(), await fx.makeCitation()].map((c) => c.citationId);

      const r1 = await jsonPost(managerA, tokenA, url(A, '/review-extractions/bulk/approve'), { ids: approve });
      expect(r1.status).toBe(200);
      expect(r1.body).toEqual({ success: true, count: 2 });
      expectManageAudit('manage.citations_bulk_approved', { ids: approve, count: 2 });

      const r2 = await jsonPost(managerA, tokenA, url(A, '/review-extractions/bulk/reject'), { ids: reject });
      expect(r2.status).toBe(200);
      expect(r2.body.count).toBe(2);
      expectManageAudit('manage.citations_bulk_rejected', { ids: reject, count: 2 });

      const r3 = await jsonPost(managerA, tokenA, url(A, '/review-extractions/bulk/delete'), { ids: del });
      expect(r3.status).toBe(200);
      expect(r3.body.count).toBe(2);
      expectManageAudit('manage.citations_bulk_deleted', { ids: del, count: 2 });

      for (const id of approve) expect(await citationStatus(id)).toBe('approved');
      for (const id of reject) expect(await citationStatus(id)).toBe('rejected');
      for (const id of del) expect(await citationStatus(id)).toBeNull();
    });

    it('refuses a bulk request mixing A and B ids as a whole and changes nothing', async () => {
      const a = await fx.makeCitation({ doc: 'A' });
      const b = await fx.makeCitation({ doc: 'B' });
      for (const action of ['approve', 'reject', 'delete']) {
        const res = await jsonPost(managerA, tokenA, url(A, `/review-extractions/bulk/${action}`), { ids: [a.citationId, b.citationId] });
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: 'Not found.', code: 'not_found' });
      }
      expect(await citationStatus(a.citationId)).toBe('pending');
      expect(await citationStatus(b.citationId)).toBe('pending');
    });

    it('gives a viewer of A 403', async () => {
      const { citationId } = await fx.makeCitation({ doc: 'A' });
      const res = await jsonPost(viewerA, tokenViewer, url(A, `/review-extractions/${citationId}/confirm`));
      expect(res.status).toBe(403);
      expect(await citationStatus(citationId)).toBe('pending');
    });

    it('previews an A citation and answers not found for a B citation (FR4.2)', async () => {
      const a = await fx.makeCitation({ doc: 'A' });
      const b = await fx.makeCitation({ doc: 'B' });
      const ok = await managerA.get(url(A, `/review-extractions/${a.citationId}/preview`)).set('Accept', 'application/json');
      expect(ok.status).toBe(200);
      expect(ok.body.ok).toBe(true);
      expect(ok.body.preview).toBeDefined();
      expect(ok.body.preview.documentHref).not.toMatch(/^\/admin\//);

      const notFound = await managerA.get(url(A, `/review-extractions/${b.citationId}/preview`)).set('Accept', 'application/json');
      expect(notFound.status).toBe(404);
    });
  });

  // ── Suggestions (FR5, FR5.1) ─────────────────────────────────────────────

  describe('authority suggestion actions (FR5)', () => {
    it('approves and rejects A suggestions singly', async () => {
      const s1 = await fx.makeSuggestion({ doc: 'A' });
      const s2 = await fx.makeSuggestion({ doc: 'A' });

      const r1 = await jsonPost(managerA, tokenA, url(A, `/authorities/suggestions/${s1.suggestionId}/approve`));
      expect(r1.status).toBe(200);
      expect(r1.body).toEqual(expect.objectContaining({ success: true, suggestionId: s1.suggestionId }));
      expect(await suggestionStatus(s1.suggestionId)).toBe('approved');
      expectManageAudit('manage.authority_suggestion_approved', { suggestionId: s1.suggestionId });

      const r2 = await jsonPost(managerA, tokenA, url(A, `/authorities/suggestions/${s2.suggestionId}/reject`));
      expect(r2.status).toBe(200);
      expect(await suggestionStatus(s2.suggestionId)).toBe('rejected');
      expectManageAudit('manage.authority_suggestion_rejected', { suggestionId: s2.suggestionId });
    });

    it('answers 409 for an already-reviewed A suggestion, as the admin handler does', async () => {
      const s = await fx.makeSuggestion({ doc: 'A', status: 'rejected' });
      const res = await jsonPost(managerA, tokenA, url(A, `/authorities/suggestions/${s.suggestionId}/approve`));
      expect(res.status).toBe(409);
    });

    it('answers not found for a B suggestion and leaves it pending', async () => {
      const s = await fx.makeSuggestion({ doc: 'B' });
      const r1 = await jsonPost(managerA, tokenA, url(A, `/authorities/suggestions/${s.suggestionId}/approve`));
      const r2 = await jsonPost(managerA, tokenA, url(A, `/authorities/suggestions/${s.suggestionId}/reject`));
      expect(r1.status).toBe(404);
      expect(r2.status).toBe(404);
      expect(await suggestionStatus(s.suggestionId)).toBe('pending');
    });

    it('bulk approves and rejects A suggestions', async () => {
      const approve = [await fx.makeSuggestion(), await fx.makeSuggestion()].map((s) => s.suggestionId);
      const reject = [await fx.makeSuggestion(), await fx.makeSuggestion()].map((s) => s.suggestionId);

      const r1 = await jsonPost(managerA, tokenA, url(A, '/authorities/suggestions/bulk/approve'), { ids: approve });
      expect(r1.status).toBe(200);
      expect(r1.body.results.filter((r) => r.success)).toHaveLength(2);
      expectManageAudit('manage.authority_suggestions_bulk_approved');

      const r2 = await jsonPost(managerA, tokenA, url(A, '/authorities/suggestions/bulk/reject'), { ids: reject });
      expect(r2.status).toBe(200);
      expect(r2.body.results.filter((r) => r.success)).toHaveLength(2);
      expectManageAudit('manage.authority_suggestions_bulk_rejected');

      for (const id of approve) expect(await suggestionStatus(id)).toBe('approved');
      for (const id of reject) expect(await suggestionStatus(id)).toBe('rejected');
    });

    it('reports an already-reviewed A suggestion per item and processes the rest', async () => {
      const reviewed = await fx.makeSuggestion({ status: 'rejected' });
      const pending = await fx.makeSuggestion();
      const res = await jsonPost(managerA, tokenA, url(A, '/authorities/suggestions/bulk/approve'), {
        ids: [reviewed.suggestionId, pending.suggestionId]
      });
      expect(res.status).toBe(200);
      expect(res.body.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: reviewed.suggestionId, success: false, error: 'already_reviewed' }),
        expect.objectContaining({ id: pending.suggestionId, success: true })
      ]));
      expect(await suggestionStatus(pending.suggestionId)).toBe('approved');
    });

    it('refuses a bulk request mixing A and B suggestions as a whole', async () => {
      const a = await fx.makeSuggestion({ doc: 'A' });
      const b = await fx.makeSuggestion({ doc: 'B' });
      for (const action of ['approve', 'reject']) {
        const res = await jsonPost(managerA, tokenA, url(A, `/authorities/suggestions/bulk/${action}`), { ids: [a.suggestionId, b.suggestionId] });
        expect(res.status).toBe(404);
      }
      expect(await suggestionStatus(a.suggestionId)).toBe('pending');
      expect(await suggestionStatus(b.suggestionId)).toBe('pending');
    });

    it('returns card context only for in-collection suggestions (FR5.1)', async () => {
      const a = await fx.makeSuggestion({ doc: 'A' });
      const b = await fx.makeSuggestion({ doc: 'B' });
      const res = await managerA
        .get(url(A, `/authorities/suggestions/context.json?ids=${a.suggestionId},${b.suggestionId}`))
        .set('Accept', 'application/json');
      expect(res.status).toBe(200);
      const ids = res.body.suggestions.map((s) => s.id);
      expect(ids).toEqual([a.suggestionId]);
    });
  });

  // ── Phrase targets (FR6) ─────────────────────────────────────────────────

  describe('phrase-target promotion (FR6)', () => {
    async function phraseKind(annotationId) {
      const row = await db.getAsync('SELECT target_kind, target_entity_id FROM sentiment_annotations WHERE id = ?', [annotationId]);
      return row;
    }

    it('promotes an A phrase and retargets only A annotations', async () => {
      const phrase = `the old mill ${fx.next()}`;
      const annA = await fx.makePhraseAnnotation(phrase, 'A');
      const annB = await fx.makePhraseAnnotation(phrase, 'B');
      const res = await formPost(managerA, tokenA, url(A, '/sentiment/phrase-targets/promote'), {
        phrase,
        phrase_normalized: phrase,
        entity_type: 'place',
        canonical_name: 'Old Mill'
      });
      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(new RegExp(`^/manage/collections/${A}/knowledge/sentiment/phrase-targets`));
      expect((await phraseKind(annA)).target_kind).toBe('entity');
      expect((await phraseKind(annB)).target_kind).toBe('phrase');
      expectManageAudit('manage.sentiment_phrase_promoted');
    });

    it('answers not found for a phrase that occurs only in B', async () => {
      const phrase = `only in b ${fx.next()}`;
      const annB = await fx.makePhraseAnnotation(phrase, 'B');
      const res = await formPost(managerA, tokenA, url(A, '/sentiment/phrase-targets/promote'), {
        phrase,
        phrase_normalized: phrase,
        entity_type: 'place',
        canonical_name: 'Nope'
      });
      expect(res.status).toBe(404);
      expect((await phraseKind(annB)).target_kind).toBe('phrase');
    });

    it('promotes to an existing entity in A, and refuses an entity with no citation in A', async () => {
      const phrase = `river crossing ${fx.next()}`;
      const annA = await fx.makePhraseAnnotation(phrase, 'A');
      const annB = await fx.makePhraseAnnotation(phrase, 'B');
      const inA = await fx.makeCitation({ doc: 'A', status: 'approved' });
      const onlyB = await fx.makeCitation({ doc: 'B', status: 'approved' });

      const refused = await formPost(managerA, tokenA, url(A, '/sentiment/phrase-targets/promote-existing'), {
        phrase,
        phrase_normalized: phrase,
        entity_id: String(onlyB.entityId)
      });
      expect(refused.status).toBe(404);
      expect((await phraseKind(annA)).target_kind).toBe('phrase');

      const ok = await formPost(managerA, tokenA, url(A, '/sentiment/phrase-targets/promote-existing'), {
        phrase,
        phrase_normalized: phrase,
        entity_id: String(inA.entityId)
      });
      expect(ok.status).toBe(302);
      expect(ok.headers.location).toMatch(new RegExp(`^/manage/collections/${A}/knowledge/sentiment/phrase-targets`));
      const after = await phraseKind(annA);
      expect(after.target_kind).toBe('entity');
      expect(after.target_entity_id).toBe(inA.entityId);
      expect((await phraseKind(annB)).target_kind).toBe('phrase');
      expectManageAudit('manage.sentiment_phrase_promoted_existing');
    });

    // Review R-03 (FR6, NFR3): the stored `promoted_from_phrase` and the
    // manage.* audit payload carry the validated normalized phrase the scope
    // check matched, never the free-form posted `phrase`.
    it('records the normalized in-scope phrase, not a mismatched posted phrase', async () => {
      const phrase = `the stone bridge ${fx.next()}`;
      const expected = db.normalizeSentimentPhrase(phrase);
      const bogus = `Something Else Entirely ${fx.next()}`;

      const annNew = await fx.makePhraseAnnotation(phrase, 'A');
      const promoted = await formPost(managerA, tokenA, url(A, '/sentiment/phrase-targets/promote'), {
        phrase: bogus,
        phrase_normalized: phrase.toUpperCase(),
        entity_type: 'place',
        canonical_name: 'Stone Bridge'
      });
      expect(promoted.status).toBe(302);
      const afterNew = await phraseKind(annNew);
      expect(afterNew.target_kind).toBe('entity');
      const created = await db.entitiesAsync.getById(afterNew.target_entity_id);
      expect(created.properties.promoted_from_phrase).toBe(expected);
      expect(lastAuditCall('manage.sentiment_phrase_promoted').phrase).toBe(expected);

      const phrase2 = `the stone weir ${fx.next()}`;
      const expected2 = db.normalizeSentimentPhrase(phrase2);
      const annExisting = await fx.makePhraseAnnotation(phrase2, 'A');
      const target = await fx.makeCitation({ doc: 'A', status: 'approved' });
      const existing = await formPost(managerA, tokenA, url(A, '/sentiment/phrase-targets/promote-existing'), {
        phrase: bogus,
        phrase_normalized: phrase2.toUpperCase(),
        entity_id: String(target.entityId)
      });
      expect(existing.status).toBe(302);
      expect((await phraseKind(annExisting)).target_entity_id).toBe(target.entityId);
      const updated = await db.entitiesAsync.getById(target.entityId);
      expect(updated.properties.promoted_from_phrase).toBe(expected2);
      expect(lastAuditCall('manage.sentiment_phrase_promoted_existing').phrase).toBe(expected2);
    });

    it('limits the typeahead search to entities in the collection', async () => {
      const name = `Searchable ${fx.next()}`;
      const inA = await fx.makeEntity({ name: `${name} Alpha` });
      await fx.cite({ entityId: inA, doc: 'A', status: 'approved' });
      const inB = await fx.makeEntity({ name: `${name} Beta` });
      await fx.cite({ entityId: inB, doc: 'B', status: 'approved' });
      const res = await managerA
        .get(url(A, `/entities/api/search?q=${encodeURIComponent(name)}`))
        .set('Accept', 'application/json');
      expect(res.status).toBe(200);
      const ids = res.body.results.map((r) => r.id);
      expect(ids).toContain(inA);
      expect(ids).not.toContain(inB);
    });
  });

  // ── Authorities (FR7) ────────────────────────────────────────────────────

  describe('authority merge and delete (FR7)', () => {
    async function authorityExists(id) {
      return !!(await db.getAsync('SELECT id FROM authorities WHERE id = ?', [id]));
    }

    it('merges two authorities wholly in A', async () => {
      const keep = await fx.makeAuthorityWithMembers({ memberDocs: [['A']] });
      const merge = await fx.makeAuthorityWithMembers({ memberDocs: [['AB']] });
      const res = await formPost(managerA, tokenA, url(A, '/authorities/bulk/merge'), {
        authority_ids: [String(keep.authorityId), String(merge.authorityId)],
        target_authority_id: String(keep.authorityId),
        returnTo: url(A, '/authorities')
      });
      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(new RegExp(`^/manage/collections/${A}/knowledge/authorities\\?.*bulkMerged=1`));
      expect(await authorityExists(merge.authorityId)).toBe(false);
      const member = await db.getAsync('SELECT authority_id FROM entities WHERE id = ?', [merge.memberIds[0]]);
      expect(member.authority_id).toBe(keep.authorityId);
      expectManageAudit('manage.authorities_bulk_merged', { targetAuthorityId: keep.authorityId });
    });

    it('deletes an authority wholly in A', async () => {
      const auth = await fx.makeAuthorityWithMembers({ memberDocs: [['A']] });
      const res = await formPost(managerA, tokenA, url(A, '/authorities/bulk/delete'), {
        authority_ids: String(auth.authorityId),
        returnTo: url(A, '/authorities')
      });
      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(/bulkDeleted=1/);
      expect(await authorityExists(auth.authorityId)).toBe(false);
      expectManageAudit('manage.authorities_bulk_deleted');
    });

    it('refuses merge or delete including an authority with a member cited outside A', async () => {
      const inA = await fx.makeAuthorityWithMembers({ memberDocs: [['A']] });
      const mixed = await fx.makeAuthorityWithMembers({ memberDocs: [['A'], ['B']] });

      const merge = await formPost(managerA, tokenA, url(A, '/authorities/bulk/merge'), {
        authority_ids: [String(inA.authorityId), String(mixed.authorityId)],
        target_authority_id: String(inA.authorityId)
      });
      expect(merge.status).toBe(404);

      const del = await formPost(managerA, tokenA, url(A, '/authorities/bulk/delete'), {
        authority_ids: [String(inA.authorityId), String(mixed.authorityId)]
      });
      expect(del.status).toBe(404);

      expect(await authorityExists(inA.authorityId)).toBe(true);
      expect(await authorityExists(mixed.authorityId)).toBe(true);
      const members = await db.allAsync('SELECT authority_id FROM entities WHERE id IN (?, ?)', mixed.memberIds);
      expect(members.every((m) => m.authority_id === mixed.authorityId)).toBe(true);
    });

    it('refuses merge or delete including an authority with no linked entities', async () => {
      const inA = await fx.makeAuthorityWithMembers({ memberDocs: [['A']] });
      const empty = await fx.makeAuthority();

      const merge = await formPost(managerA, tokenA, url(A, '/authorities/bulk/merge'), {
        authority_ids: [String(inA.authorityId), String(empty)],
        target_authority_id: String(inA.authorityId)
      });
      expect(merge.status).toBe(404);

      const del = await formPost(managerA, tokenA, url(A, '/authorities/bulk/delete'), {
        authority_ids: [String(empty)]
      });
      expect(del.status).toBe(404);
      expect(await authorityExists(empty)).toBe(true);
      expect(await authorityExists(inA.authorityId)).toBe(true);
    });

    it('falls back to A\'s manage authorities list for an /admin or another collection\'s returnTo', async () => {
      for (const returnTo of ['/admin/knowledge/authorities', url(B, '/authorities'), 'https://example.com/']) {
        const auth = await fx.makeAuthorityWithMembers({ memberDocs: [['A']] });
        const res = await formPost(managerA, tokenA, url(A, '/authorities/bulk/delete'), {
          authority_ids: String(auth.authorityId),
          returnTo
        });
        expect(res.status).toBe(302);
        expect(res.headers.location).toMatch(new RegExp(`^/manage/collections/${A}/knowledge/authorities\\?`));
      }
    });
  });

  // ── Admin side (FR9) ─────────────────────────────────────────────────────

  describe('admin side unchanged (FR9)', () => {
    it('still refuses a manager posting to the admin review endpoint', async () => {
      const { citationId } = await fx.makeCitation({ doc: 'A' });
      const res = await jsonPost(managerA, tokenA, `/admin/knowledge/review-extractions/${citationId}/confirm`);
      expect(res.status).toBe(403);
      expect(await citationStatus(citationId)).toBe('pending');
    });

    it('still lets an admin confirm through the admin endpoint', async () => {
      const { citationId } = await fx.makeCitation({ doc: 'B' });
      const adminToken = await csrfFor(adminAgent, '/admin/knowledge/review-extractions');
      const res = await jsonPost(adminAgent, adminToken, `/admin/knowledge/review-extractions/${citationId}/confirm`);
      expect(res.status).toBe(200);
      expect(await citationStatus(citationId)).toBe('approved');
    });
  });
});
