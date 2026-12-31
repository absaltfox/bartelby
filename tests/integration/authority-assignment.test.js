'use strict';

// Regression tests for the entity/authority model side of authority link
// flapping (intent 261230): unlink stores NULL (FR7.1), automatic and curator
// side effects mark pending suggestions `superseded` rather than a
// reviewer-less `rejected` (FR6.3, FR6.4), and generic-term learning counts
// only curator decisions and punctuated names (FR8.1, FR8.2). Governing doc:
// docs/knowledge-graph-design.md "Authority Link Suggestions", "Generic
// Authority Terms".

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret-for-jest-only-32ch';
process.env.DISABLE_BACKGROUND_WORKER = '1';
process.env.DATABASE_DRIVER = 'sqljs';
process.env.STORAGE_DRIVER = 'local';

const bcrypt = require('bcryptjs');

let db;
let curatorId;

beforeAll(async () => {
  jest.resetModules();
  const server = require('../../server');
  await server.initApp();
  db = require('../../database/db');
  curatorId = await db.usersAsync.create({
    username: 'assignment_curator',
    email: 'assignment-curator@example.com',
    passwordHash: bcrypt.hashSync('password123!', 4),
    role: 'admin',
    status: 'active',
    accessAll: true,
    canUseSystemApiKeys: false
  });
}, 180_000);

async function makeEntity(name, type = 'person') {
  return await db.entitiesAsync.create({ entity_type: type, canonical_name: name, description: null, properties: {} });
}

async function makeAuthority(name, type = 'person') {
  return await db.authoritiesAsync.create({ authority_type: type, canonical_name: name, description: null, properties: {} });
}

async function insertSuggestion(entityId, authorityId, status = 'pending', reviewer = null) {
  const result = await db.runAsync(`
    INSERT INTO authority_link_suggestions (entity_id, suggested_authority_id, confidence, match_method, status, reviewed_by_user_id)
    VALUES (?, ?, 0.8, 'embedding', ?, ?)
  `, [entityId, authorityId, status, reviewer]);
  return result.lastInsertRowid;
}

async function suggestionRow(id) {
  return await db.getAsync('SELECT * FROM authority_link_suggestions WHERE id = ?', [id]);
}

describe('assignAuthority (FR7.1, FR6.3)', () => {
  it('unlink stores NULL, not 0', async () => {
    const authorityId = await makeAuthority('Assign Unlink Okafor');
    const entityId = await makeEntity('Assign Unlink Okafor');
    await db.entitiesAsync.assignAuthority(entityId, authorityId);

    await db.entitiesAsync.assignAuthority(entityId, null);

    const row = await db.getAsync('SELECT authority_id FROM entities WHERE id = ?', [entityId]);
    expect(row.authority_id).toBeNull();
  });

  it('a curator assign marks pending suggestions superseded, not rejected', async () => {
    const a1 = await makeAuthority('Assign Pending Okafor One');
    const a2 = await makeAuthority('Assign Pending Okafor Two');
    const entityId = await makeEntity('Assign Pending Okafor');
    const s1 = await insertSuggestion(entityId, a1);
    const s2 = await insertSuggestion(entityId, a2);

    await db.entitiesAsync.assignAuthority(entityId, a1);

    for (const id of [s1, s2]) {
      const row = await suggestionRow(id);
      expect(row.status).toBe('superseded');
      expect(row.reviewed_by_user_id).toBeNull();
    }
  });

  it('an unlink and a reassign mark pending suggestions superseded', async () => {
    const a1 = await makeAuthority('Assign Reassign Okafor One');
    const a2 = await makeAuthority('Assign Reassign Okafor Two');
    const entityId = await makeEntity('Assign Reassign Okafor');
    await db.entitiesAsync.assignAuthority(entityId, a1);

    const beforeReassign = await insertSuggestion(entityId, a2);
    await db.entitiesAsync.assignAuthority(entityId, a2);
    expect((await suggestionRow(beforeReassign)).status).toBe('superseded');

    const a3 = await makeAuthority('Assign Reassign Okafor Three');
    const beforeUnlink = await insertSuggestion(entityId, a3);
    await db.entitiesAsync.assignAuthority(entityId, null);
    expect((await suggestionRow(beforeUnlink)).status).toBe('superseded');
  });
});

describe('suggestion side effects (FR6.3, FR8.1)', () => {
  it('createIfMissing for an already-linked entity marks its pending suggestion superseded', async () => {
    const a1 = await makeAuthority('Create Linked Mbeki One');
    const a2 = await makeAuthority('Create Linked Mbeki Two');
    const entityId = await makeEntity('Create Linked Mbeki');
    const pending = await insertSuggestion(entityId, a2);
    await db.runAsync('UPDATE entities SET authority_id = ? WHERE id = ?', [a1, entityId]);

    const result = await db.authorityLinkSuggestionsAsync.createIfMissing({
      entity_id: entityId, suggested_authority_id: a2, confidence: 0.8, match_method: 'embedding'
    });

    expect(result).toBeNull();
    const row = await suggestionRow(pending);
    expect(row.status).toBe('superseded');
    expect(row.reviewed_by_user_id).toBeNull();
  });

  it('approving one suggestion marks the entity\'s other pending suggestions superseded', async () => {
    const a1 = await makeAuthority('Approve Sibling Mbeki One');
    const a2 = await makeAuthority('Approve Sibling Mbeki Two');
    const entityId = await makeEntity('Approve Sibling Mbeki');
    const chosen = await insertSuggestion(entityId, a1);
    const sibling = await insertSuggestion(entityId, a2);

    await db.authorityLinkSuggestionsAsync.approve(chosen, curatorId);

    expect((await suggestionRow(chosen)).status).toBe('approved');
    const siblingRow = await suggestionRow(sibling);
    expect(siblingRow.status).toBe('superseded');
    expect(siblingRow.reviewed_by_user_id).toBeNull();
  });
});

describe('generic-term learning (FR8.1, FR8.2)', () => {
  async function termRow(normalized, type) {
    return await db.getAsync(
      'SELECT * FROM authority_generic_terms WHERE normalized_term = ? AND entity_type = ?',
      [normalized, type]
    );
  }

  it('ignores reviewer-less rejections', async () => {
    const authorityId = await makeAuthority('Wharf Learning Office', 'organization');
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      const entityId = await makeEntity('Wharf Learning Office', 'organization');
      // Four legacy reviewer-less rejections (from the old job churn), one pending.
      ids.push(await insertSuggestion(entityId, authorityId, i < 4 ? 'rejected' : 'pending'));
    }

    await db.authorityLinkSuggestionsAsync.reject(ids[4], curatorId);

    expect(await termRow('wharf learning office', 'organization')).toBeFalsy();
  });

  it('counts names that differ only in punctuation ("R. Quill" / "R Quill")', async () => {
    const authorityId = await makeAuthority('R. Quill Learner', 'person');
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      const entityId = await makeEntity(i % 2 === 0 ? 'R. Quill Learner' : 'R Quill Learner', 'person');
      ids.push(await insertSuggestion(entityId, authorityId));
    }

    for (const id of ids) {
      await db.authorityLinkSuggestionsAsync.reject(id, curatorId);
    }

    const term = await termRow('r quill learner', 'person');
    expect(term).toBeTruthy();
    expect(term.status).toBe('suggested');
  });
});

describe('review queue treats superseded as closed (FR6.4)', () => {
  it('leaves superseded out of the pending list and counts, and does not count it as rejected', async () => {
    const authorityId = await makeAuthority('Queue Superseded Ndlovu');
    const entityId = await makeEntity('Queue Superseded Ndlovu');
    const before = await db.authorityLinkSuggestionsAsync.getStatusCounts();
    const pendingBefore = await db.authorityLinkSuggestionsAsync.countPending();

    const id = await insertSuggestion(entityId, authorityId, 'superseded');

    const pending = await db.authorityLinkSuggestionsAsync.list('pending', 500);
    expect(pending.map((r) => r.id)).not.toContain(id);
    expect(await db.authorityLinkSuggestionsAsync.countPending()).toBe(pendingBefore);

    const after = await db.authorityLinkSuggestionsAsync.getStatusCounts();
    expect(after.pending).toBe(before.pending);
    expect(after.rejected).toBe(before.rejected);
    expect(after.superseded).toBe((before.superseded || 0) + 1);

    const superseded = await db.authorityLinkSuggestionsAsync.list('superseded', 500);
    expect(superseded.map((r) => r.id)).toContain(id);
  });
});
