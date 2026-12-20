'use strict';

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.DATABASE_DRIVER = process.env.DATABASE_DRIVER || 'sqljs';
process.env.STORAGE_DRIVER = process.env.STORAGE_DRIVER || 'local';
process.env.DISABLE_BACKGROUND_WORKER = '1';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'playwright-session-secret-for-tests-32ch';
process.env.BOOTSTRAP_ADMIN_TOKEN = process.env.BOOTSTRAP_ADMIN_TOKEN || 'playwright-bootstrap-token';

const { app, initApp } = require('../../server');

const port = parseInt(process.env.PORT || process.env.PLAYWRIGHT_PORT || '3107', 10);

async function seedCuratorBrowserFixture() {
  const db = require('../../database/db');
  await db.runAsync(
    `INSERT OR IGNORE INTO relationship_types
      (name, label, category, frequency, source_type, target_type)
     VALUES ('mentioned_in', 'Mentioned In', 'general', 'common', '', '')`
  );

  const document = await db.runAsync(
    `INSERT INTO documents (title, image_path, metadata)
     VALUES ('Playwright Curator UX Document', NULL, '{}')`
  );
  const documentId = document.lastInsertRowid;
  const transcriptContent = 'Playwright curator evidence appears in this transcript for preview focus.';
  const transcript = await db.runAsync(
    `INSERT INTO transcripts (document_id, content, transcriber, is_best)
     VALUES (?, ?, 'Playwright Test', 1)`,
    [documentId, transcriptContent]
  );
  const transcriptId = transcript.lastInsertRowid;

  const source = await db.runAsync(
    `INSERT INTO entities (entity_type, canonical_name)
     VALUES ('person', 'Playwright Curator Source')`
  );
  const target = await db.runAsync(
    `INSERT INTO entities (entity_type, canonical_name)
     VALUES ('role', 'Playwright Curator Role')`
  );
  const relationship = await db.runAsync(
    `INSERT INTO relationships (source_entity_id, target_entity_id, relationship_type)
     VALUES (?, ?, 'mentioned_in')`,
    [source.lastInsertRowid, target.lastInsertRowid]
  );

  await db.runAsync(
    `INSERT INTO citations
       (entity_id, relationship_id, transcript_id, document_id, passage_start, passage_end,
        passage_text, extraction_method, extraction_model, approval_status, confidence)
     VALUES
       (NULL, ?, ?, ?, 0, 29, 'Playwright curator evidence appears',
        'llm_auto', 'playwright', 'pending', 0.71)`,
    [relationship.lastInsertRowid, transcriptId, documentId]
  );
}

async function seedPublicReaderBrowserFixture() {
  const db = require('../../database/db');
  await db.runAsync(
    `INSERT OR IGNORE INTO relationship_types
      (name, label, category, frequency, source_type, target_type)
     VALUES ('mentioned_in', 'Mentioned In', 'general', 'common', '', '')`
  );

  const publicCollection = await db.runAsync(
    `INSERT INTO collections
       (name, description, is_public, is_world_public, allow_export, auto_group_pages)
     VALUES ('Playwright Public Reader Collection', 'Visible without login', 0, 1, 0, 0)`
  );
  await db.runAsync(
    `INSERT INTO collections
       (name, description, is_public, is_world_public, allow_export, auto_group_pages)
     VALUES ('Playwright Private Reader Collection', 'Hidden without login', 0, 0, 0, 0)`
  );

  const document = await db.runAsync(
    `INSERT INTO documents (title, image_path, metadata)
     VALUES ('Playwright Public Reader Document', NULL, '{}')`
  );
  const documentId = document.lastInsertRowid;
  await db.runAsync(
    `INSERT INTO document_collections (document_id, collection_id)
     VALUES (?, ?)`,
    [documentId, publicCollection.lastInsertRowid]
  );
  const transcript = await db.runAsync(
    `INSERT INTO transcripts (document_id, content, transcriber, is_best)
     VALUES (?, 'Ada and Charles appear in public graph evidence.', 'Playwright Test', 1)`,
    [documentId]
  );
  const source = await db.runAsync(
    `INSERT INTO entities (entity_type, canonical_name)
     VALUES ('person', 'Playwright Public Ada')`
  );
  const target = await db.runAsync(
    `INSERT INTO entities (entity_type, canonical_name)
     VALUES ('person', 'Playwright Public Charles')`
  );
  const relationship = await db.runAsync(
    `INSERT INTO relationships (source_entity_id, target_entity_id, relationship_type)
     VALUES (?, ?, 'mentioned_in')`,
    [source.lastInsertRowid, target.lastInsertRowid]
  );

  for (const entityId of [source.lastInsertRowid, target.lastInsertRowid]) {
    await db.runAsync(
      `INSERT INTO citations
         (entity_id, relationship_id, transcript_id, document_id, passage_start, passage_end,
          passage_text, extraction_method, extraction_model, approval_status, confidence)
       VALUES
         (?, NULL, ?, ?, 0, 44, 'Ada and Charles appear in public graph evidence.',
          'manual', 'playwright', 'approved', 1)`,
      [entityId, transcript.lastInsertRowid, documentId]
    );
  }
  await db.runAsync(
    `INSERT INTO citations
       (entity_id, relationship_id, transcript_id, document_id, passage_start, passage_end,
        passage_text, extraction_method, extraction_model, approval_status, confidence)
     VALUES
       (NULL, ?, ?, ?, 0, 44, 'Ada and Charles appear in public graph evidence.',
        'manual', 'playwright', 'approved', 1)`,
    [relationship.lastInsertRowid, transcript.lastInsertRowid, documentId]
  );
}

// The manage knowledge workbench as a collection manager (#125, #126; B2
// Build and Test). Creating any user ends the /setup bootstrap (it only runs
// while the user table is empty), so the administrator curator-smoke.spec.js
// signs in as is seeded here too, with the same credentials it uses.
async function seedManageKnowledgeBrowserFixture() {
  const bcrypt = require('bcryptjs');
  const db = require('../../database/db');

  await db.usersAsync.create({
    username: 'playwrightadmin',
    email: 'playwrightadmin@example.com',
    passwordHash: bcrypt.hashSync('pw-abcdefgh99!', 4),
    role: 'admin',
    status: 'active',
    accessAll: true,
    canUseSystemApiKeys: false
  });

  const collectionId = await db.collectionsAsync.create({
    name: 'Playwright Manage Collection',
    description: 'Collection-scoped knowledge workbench fixture',
    is_public: false,
    is_world_public: false,
    allow_export: false,
    auto_group_pages: false,
    createdBy: null
  });
  const documentId = await db.documentsAsync.create({
    title: 'Playwright Manage Document',
    date_created: null,
    description: null,
    image_path: null,
    metadata: {}
  });
  await db.documentCollectionsAsync.add(documentId, collectionId);
  const transcriptId = await db.transcriptsAsync.create({
    document_id: documentId,
    content: 'Playwright Manage Archivist wrote to the keeper of the playwright manage lighthouse.',
    transcriber: 'Playwright Test',
    notes: null
  });

  async function cite(entityId, status, passage) {
    return db.citationsAsync.create({
      entity_id: entityId,
      relationship_id: null,
      date_expression_id: null,
      transcript_id: transcriptId,
      document_id: documentId,
      passage_start: 0,
      passage_end: 26,
      passage_text: passage,
      extraction_method: 'llm_auto',
      confidence: 0.7,
      approval_status: status
    });
  }

  async function entity(name) {
    return db.entitiesAsync.create({
      entity_type: 'person',
      canonical_name: name,
      description: null,
      properties: {},
      authority_id: null
    });
  }

  // Pending review cards: each browser project approves one and bulk-rejects
  // two, so seed enough for both projects.
  for (let i = 1; i <= 8; i += 1) {
    const name = `Playwright Manage Person ${i}`;
    await cite(await entity(name), 'pending', `A letter from ${name} about the lighthouse.`);
  }

  // An approved entity for the promote-existing typeahead.
  await cite(await entity('Playwright Manage Archivist'), 'approved', 'Playwright Manage Archivist wrote to the keeper.');

  // Pending authority suggestions: one per browser project.
  for (let i = 1; i <= 2; i += 1) {
    const entityId = await entity(`Playwright Manage Suggested ${i}`);
    await cite(entityId, 'approved', `Playwright Manage Suggested ${i} signed the log.`);
    const authorityId = await db.authoritiesAsync.create({
      authority_type: 'person',
      canonical_name: `Playwright Manage Authority ${i}`,
      description: null,
      properties: {},
      external_source: null,
      external_key: null
    });
    await db.authorityLinkSuggestionsAsync.createIfMissing({
      entity_id: entityId,
      suggested_authority_id: authorityId,
      confidence: 0.9,
      match_method: 'exact_canonical',
      status: 'pending'
    });
  }

  const phrase = 'playwright manage lighthouse';
  await db.runAsync(`
    INSERT INTO sentiment_annotations (
      transcript_id, document_id, span_start, span_end,
      evidence_excerpt, polarity, intensity, confidence,
      voice_role, target_kind, target_entity_id, target_phrase,
      emotion_phrase_verbatim, approval_status, auto_approved
    ) VALUES (?, ?, 0, ?, ?, 'neutral', 'low', 0.9, 'author',
              'phrase', NULL, ?, ?, 'approved', 0)
  `, [transcriptId, documentId, phrase.length, `evidence with ${phrase}`, phrase, `verbatim ${phrase}`]);

  const managerId = await db.usersAsync.create({
    username: 'playwrightmanager',
    email: 'playwrightmanager@example.com',
    passwordHash: bcrypt.hashSync('pw-manager-abc99!', 4),
    role: 'user',
    status: 'active',
    accessAll: false,
    canUseSystemApiKeys: false
  });
  await db.userCollectionAccessAsync.grant(managerId, collectionId, 'manager');
}

initApp()
  .then(seedCuratorBrowserFixture)
  .then(seedPublicReaderBrowserFixture)
  .then(seedManageKnowledgeBrowserFixture)
  .then(() => {
    const server = app.listen(port, '127.0.0.1', () => {
      console.log(`[playwright] Bartelby test server listening on http://127.0.0.1:${port}`);
    });

    function shutdown() {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(1), 5000).unref();
    }

    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  })
  .catch((err) => {
    console.error('[playwright] Failed to start Bartelby test server:', err);
    process.exit(1);
  });
