'use strict';

/**
 * Shared fixture for the manage knowledge workbench regression tests
 * (#125, #126). Boots the real app through `initApp()` so the
 * `server.js` `/admin` gate and the manage router's guards are exercised
 * (developer-scan F6), and seeds two collections whose items let each test
 * check "in the collection" against "only in another collection".
 *
 * Logins are rate-limited (20 per 15 minutes), so each test file builds one
 * fixture in `beforeAll` and logs each agent in once.
 *
 * Callers must set the test environment variables (NODE_ENV, SESSION_SECRET,
 * DISABLE_BACKGROUND_WORKER, DATABASE_DRIVER, STORAGE_DRIVER,
 * BOOTSTRAP_ADMIN_TOKEN) before requiring this module, as the existing
 * integration suites do.
 */

const bcrypt = require('bcryptjs');
const request = require('supertest');

const PASSWORD = 'password123!';
const ADMIN_PASSWORD = 'pw-abcdefgh99!';

function extractCsrfToken(html) {
  const match = String(html || '').match(/meta name="csrf-token" content="([^"]+)"/)
    || String(html || '').match(/name="_csrf"\s+value="([^"]+)"/);
  return match ? match[1] : null;
}

async function login(agent, username, password) {
  const page = await agent.get('/login');
  const csrf = extractCsrfToken(page.text);
  const res = await agent.post('/login').type('form').send({ username, password, _csrf: csrf });
  if (res.status !== 302) {
    throw new Error(`login failed for ${username}: ${res.status}`);
  }
}

async function bootApp() {
  jest.resetModules();
  const server = require('../../server');
  await server.initApp();
  const db = require('../../database/db');
  return { app: server.app, db };
}

async function createAdminAgent(app, username) {
  const setupAgent = request.agent(app);
  const setupPage = await setupAgent.get('/setup');
  await setupAgent.post('/setup').type('form').send({
    username,
    password: ADMIN_PASSWORD,
    confirm: ADMIN_PASSWORD,
    bootstrap_token: process.env.BOOTSTRAP_ADMIN_TOKEN,
    _csrf: extractCsrfToken(setupPage.text)
  });
  const agent = request.agent(app);
  await login(agent, username, ADMIN_PASSWORD);
  return agent;
}

/**
 * Seeds collections A and B, documents docA (in A), docB (in B) and docAB
 * (in A and B), each with a transcript, and the item factories the tests use.
 * Returns ids plus `make*` helpers that create fresh rows per test, so a
 * mutating test never shares a row with another.
 */
async function seedWorkbench(db, { label = 'kw' } = {}) {
  const unique = `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  let counter = 0;
  const next = () => `${unique}-${++counter}`;

  async function makeCollection(name) {
    return db.collectionsAsync.create({
      name: `${name} ${unique}`,
      description: null,
      is_public: false,
      is_world_public: false,
      allow_export: false,
      auto_group_pages: false,
      createdBy: null
    });
  }

  const collectionA = await makeCollection('Collection A');
  const collectionB = await makeCollection('Collection B');

  async function makeDocument(title, collectionIds) {
    const documentId = await db.documentsAsync.create({
      title: `${title} ${unique}`,
      date_created: null,
      description: null,
      image_path: null,
      metadata: {}
    });
    for (const collectionId of collectionIds) {
      await db.documentCollectionsAsync.add(documentId, collectionId);
    }
    const transcriptId = await db.transcriptsAsync.create({
      document_id: documentId,
      content: `Transcript for ${title}. Ada Lovelace wrote to Charles Babbage about the engine.`,
      transcriber: 'fixture',
      notes: null
    });
    return { documentId, transcriptId };
  }

  const docs = {
    A: await makeDocument('Doc A', [collectionA]),
    B: await makeDocument('Doc B', [collectionB]),
    AB: await makeDocument('Doc AB', [collectionA, collectionB])
  };

  async function makeEntity({ type = 'person', name, authorityId = null } = {}) {
    return db.entitiesAsync.create({
      entity_type: type,
      canonical_name: name || `Entity ${next()}`,
      description: null,
      properties: {},
      authority_id: authorityId
    });
  }

  async function cite({ entityId = null, relationshipId = null, dateExpressionId = null, doc = 'A', status = 'pending', passage }) {
    const d = docs[doc];
    return db.citationsAsync.create({
      entity_id: entityId,
      relationship_id: relationshipId,
      date_expression_id: dateExpressionId,
      transcript_id: d.transcriptId,
      document_id: d.documentId,
      passage_start: 0,
      passage_end: 10,
      passage_text: passage || `Passage ${next()} naming the subject`,
      extraction_method: 'llm_auto',
      confidence: 0.5,
      approval_status: status
    });
  }

  // An entity citation; the entity's name is in the passage so the card
  // review note reads "explicitly names".
  async function makeCitation({ doc = 'A', status = 'pending' } = {}) {
    const name = `Person ${next()}`;
    const entityId = await makeEntity({ name });
    const citationId = await cite({ entityId, doc, status, passage: `A letter from ${name} about the engine.` });
    return { citationId, entityId, name };
  }

  async function makeRelationshipCitation({ doc = 'A', status = 'pending' } = {}) {
    const sourceName = `Source ${next()}`;
    const targetName = `Target ${next()}`;
    const sourceId = await makeEntity({ name: sourceName });
    const targetId = await makeEntity({ name: targetName });
    const relationshipId = await db.relationshipsAsync.create({
      source_entity_id: sourceId,
      target_entity_id: targetId,
      relationship_type: 'corresponded_with',
      label: null,
      properties: {},
      confidence: 0.5,
      voice_role: 'speaker',
      expressed_by_entity_id: sourceId
    });
    const citationId = await cite({
      relationshipId,
      doc,
      status,
      passage: `${sourceName} corresponded with ${targetName}.`
    });
    return { citationId, relationshipId, sourceId, targetId, sourceName, targetName };
  }

  async function makeAuthority({ type = 'person', name } = {}) {
    return db.authoritiesAsync.create({
      authority_type: type,
      canonical_name: name || `Authority ${next()}`,
      description: null,
      properties: {},
      external_source: null,
      external_key: null
    });
  }

  // A pending suggestion whose entity is cited in `doc`.
  async function makeSuggestion({ doc = 'A', status = 'pending' } = {}) {
    const entityId = await makeEntity();
    await cite({ entityId, doc, status: 'approved' });
    const authorityId = await makeAuthority();
    const suggestionId = await db.authorityLinkSuggestionsAsync.createIfMissing({
      entity_id: entityId,
      suggested_authority_id: authorityId,
      confidence: 0.9,
      match_method: 'exact_canonical',
      status: 'pending'
    });
    if (status !== 'pending') {
      await db.runAsync('UPDATE authority_link_suggestions SET status = ? WHERE id = ?', [status, suggestionId]);
    }
    return { suggestionId, entityId, authorityId };
  }

  // An authority whose members are cited in the given documents. `docs` is a
  // list per member: [['A'], ['A','B']] gives two members.
  async function makeAuthorityWithMembers({ memberDocs = [['A']], type = 'person' } = {}) {
    const authorityId = await makeAuthority({ type });
    const memberIds = [];
    for (const docKeys of memberDocs) {
      const entityId = await makeEntity({ type, authorityId });
      for (const docKey of docKeys) {
        await cite({ entityId, doc: docKey, status: 'approved' });
      }
      memberIds.push(entityId);
    }
    return { authorityId, memberIds };
  }

  async function makePhraseAnnotation(phrase, doc = 'A') {
    const d = docs[doc];
    const result = await db.runAsync(`
      INSERT INTO sentiment_annotations (
        transcript_id, document_id, span_start, span_end,
        evidence_excerpt, polarity, intensity, confidence,
        voice_role, target_kind, target_entity_id, target_phrase,
        emotion_phrase_verbatim, approval_status, auto_approved
      ) VALUES (?, ?, ?, ?, ?, 'neutral', 'low', 0.9, 'author',
                'phrase', NULL, ?, ?, 'approved', 0)
    `, [d.transcriptId, d.documentId, 0, Math.max(1, phrase.length), `evidence with ${phrase}`, phrase, `verbatim ${phrase}`]);
    return result.lastInsertRowid;
  }

  async function makeUser(prefix, grants = []) {
    const username = `${prefix}-${unique}`;
    const userId = await db.usersAsync.create({
      username,
      email: `${username}@example.com`,
      passwordHash: bcrypt.hashSync(PASSWORD, 4),
      role: 'user',
      status: 'active',
      accessAll: false,
      canUseSystemApiKeys: false
    });
    for (const [collectionId, role] of grants) {
      await db.userCollectionAccessAsync.grant(userId, collectionId, role);
    }
    return { userId, username };
  }

  return {
    unique,
    next,
    collectionA,
    collectionB,
    docs,
    makeEntity,
    cite,
    makeCitation,
    makeRelationshipCitation,
    makeAuthority,
    makeSuggestion,
    makeAuthorityWithMembers,
    makePhraseAnnotation,
    makeUser,
    manageUrl: (collectionId, suffix = '') => `/manage/collections/${collectionId}/knowledge${suffix}`
  };
}

async function loginAgent(app, username) {
  const agent = request.agent(app);
  await login(agent, username, PASSWORD);
  return agent;
}

// The page's masked CSRF token, read from the meta tag of a page the agent
// can open. Page scripts send it as `X-CSRF-Token`; forms send `_csrf`.
async function csrfFor(agent, url) {
  const res = await agent.get(url);
  return extractCsrfToken(res.text);
}

module.exports = {
  bootApp,
  createAdminAgent,
  seedWorkbench,
  loginAgent,
  csrfFor,
  extractCsrfToken
};
