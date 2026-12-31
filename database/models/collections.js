'use strict';

// Shared phrase normalizer used by listCollectionsWithPhraseAnnotation.
// Imported from the module-level export of sentiment.js so the SQL fragment
// stays byte-identical to normalizePhraseSql everywhere else in the codebase.
const { normalizePhraseSql } = require('./sentiment');

module.exports = (db, runAsync, getAsync, allAsync, saveDatabase, run, get, all) => {
// Turso (libsql over HTTP) auto-commits every statement and does not support
// BEGIN EXCLUSIVE across separate HTTP calls.  On Turso we execute statements
// directly; on local SQLite we wrap in an exclusive transaction for atomicity.
async function withExclusiveLock(fn) {
  if (process.env.DATABASE_DRIVER === 'turso') {
    return await fn();
  }
  await runAsync('BEGIN EXCLUSIVE');
  try {
    const result = await fn();
    await runAsync('COMMIT');
    return result;
  } catch (err) {
    await runAsync('ROLLBACK').catch(() => {});
    throw err;
  }
}
function withExclusiveLockSync(fn) {
  if (process.env.DATABASE_DRIVER === 'turso') {
    return fn();
  }
  run('BEGIN EXCLUSIVE');
  try {
    const result = fn();
    run('COMMIT');
    return result;
  } catch (err) {
    try { run('ROLLBACK'); } catch (e) { void e; }
    throw err;
  }
}

// The id of the document whose page 1 is the collection `thumbnail`, in the
// same COALESCE order: the preview document when it has an image, else the
// newest document. Delivery needs it to turn an IIIF thumbnail into a proxy
// URL (#72, FR2; utils/document-assets.js). A computed query column, not a
// schema change. Used by every thumbnail query, sync and async alike
// (docs/development-principles.md "Guards must be symmetric").
const THUMBNAIL_DOCUMENT_ID_SQL = `
           COALESCE(
             (SELECT d.id FROM documents d
              WHERE d.id = c.preview_document_id AND d.image_path IS NOT NULL),
             (SELECT d.id FROM documents d
              INNER JOIN document_collections dc ON d.id = dc.document_id
              WHERE dc.collection_id = c.id
              ORDER BY d.created_at DESC LIMIT 1)
           ) AS thumbnail_document_id`;

// Shared SELECT skeleton for the public/auth/admin landing-page queries.
// Each visibility variant appends its own WHERE clause and ORDER BY so the
// filter runs in SQL instead of being applied in JS.
function thumbnailsBaseSelect() {
  return `
    SELECT c.*,
           (SELECT COUNT(*) FROM document_collections WHERE collection_id = c.id) AS document_count,
           (SELECT COUNT(*)
            FROM transcripts t
            INNER JOIN document_collections dc ON dc.document_id = t.document_id
            WHERE dc.collection_id = c.id) AS transcript_count,
           (SELECT MAX(d.created_at)
            FROM documents d
            INNER JOIN document_collections dc ON d.id = dc.document_id
            WHERE dc.collection_id = c.id) AS latest_document_at,
           (SELECT MIN(CAST(substr(d.date_created, 1, 4) AS INTEGER))
            FROM documents d
            INNER JOIN document_collections dc ON d.id = dc.document_id
            WHERE dc.collection_id = c.id
              AND d.date_created GLOB '[0-9][0-9][0-9][0-9]*') AS min_year,
           (SELECT MAX(CAST(substr(d.date_created, 1, 4) AS INTEGER))
            FROM documents d
            INNER JOIN document_collections dc ON d.id = dc.document_id
            WHERE dc.collection_id = c.id
              AND d.date_created GLOB '[0-9][0-9][0-9][0-9]*') AS max_year,
           COALESCE(
             (SELECT d.image_path FROM documents d WHERE d.id = c.preview_document_id),
             (SELECT d.image_path FROM documents d
              INNER JOIN document_collections dc ON d.id = dc.document_id
              WHERE dc.collection_id = c.id
              ORDER BY d.created_at DESC LIMIT 1)
           ) AS thumbnail,${THUMBNAIL_DOCUMENT_ID_SQL}
    FROM collections c
  `;
}
const collections = {
  getAll() {
    return all(`
      SELECT c.*,
             (SELECT COUNT(*) FROM document_collections WHERE collection_id = c.id) as document_count
      FROM collections c
      ORDER BY c.name
    `);
  },

  getAllWithThumbnails() {
    return all(`
      SELECT c.*,
             (SELECT COUNT(*) FROM document_collections WHERE collection_id = c.id) as document_count,
             COALESCE(
               (SELECT d.image_path FROM documents d WHERE d.id = c.preview_document_id),
               (SELECT d.image_path FROM documents d
                INNER JOIN document_collections dc ON d.id = dc.document_id
                WHERE dc.collection_id = c.id
                ORDER BY d.created_at DESC LIMIT 1)
             ) as thumbnail,${THUMBNAIL_DOCUMENT_ID_SQL}
      FROM collections c
      ORDER BY c.name
    `);
  },

  getById(id) {
    return get('SELECT * FROM collections WHERE id = ?', [id]);
  },

  canAccess(collectionId, userId, isAdmin, accessAll) {
    if (isAdmin || accessAll) return true;

    if (!userId) {
      // Unauthenticated: world-public only
      const result = get(`SELECT id FROM collections WHERE id = ? AND is_world_public = 1`, [collectionId]);
      return !!result;
    }

    const result = get(`
      SELECT c.id
      FROM collections c
      LEFT JOIN user_collection_access uca
        ON c.id = uca.collection_id AND uca.user_id = ?
      WHERE c.id = ?
        AND (c.is_public = 1 OR c.is_world_public = 1 OR uca.user_id IS NOT NULL)
    `, [userId, collectionId]);

    return !!result;
  },

  create({ name, description, is_public, is_world_public, allow_export, createdBy }) {
    const result = run(
      'INSERT INTO collections (name, description, is_public, is_world_public, allow_export, created_by) VALUES (?, ?, ?, ?, ?, ?)',
      [name, description || null, is_public ? 1 : 0, is_world_public ? 1 : 0, allow_export ? 1 : 0, createdBy || null]
    );
    return result.lastInsertRowid;
  },

  update(id, { name, description, is_public, is_world_public }) {
    run('UPDATE collections SET name = ?, description = ?, is_public = ?, is_world_public = ? WHERE id = ?',
      [name, description || null, is_public ? 1 : 0, is_world_public ? 1 : 0, id]);
  },

  setPreviewDocument(id, documentId) {
    if (documentId != null) {
      const belongsToCollection = get(`
        SELECT 1
        FROM document_collections
        WHERE collection_id = ? AND document_id = ?
      `, [id, documentId]);
      if (!belongsToCollection) {
        throw new Error('Preview document must belong to the collection');
      }
    }
    run('UPDATE collections SET preview_document_id = ? WHERE id = ?',
      [documentId || null, id]);
  },

  delete(id) {
    return run('DELETE FROM collections WHERE id = ?', [id]);
  }
};

const collectionsAsync = {
  async getAll() {
    return await allAsync(`
      SELECT c.*,
             (SELECT COUNT(*) FROM document_collections WHERE collection_id = c.id) as document_count
      FROM collections c
      ORDER BY c.name
    `);
  },

  async getCount() {
    const row = await getAsync('SELECT COUNT(*) AS n FROM collections');
    return Number(row?.n || 0);
  },

  async getAllWithThumbnails() {
    return await allAsync(`
      SELECT c.*,
             (SELECT COUNT(*) FROM document_collections WHERE collection_id = c.id) as document_count,
             COALESCE(
               (SELECT d.image_path FROM documents d WHERE d.id = c.preview_document_id),
               (SELECT d.image_path FROM documents d
                INNER JOIN document_collections dc ON d.id = dc.document_id
                WHERE dc.collection_id = c.id
                ORDER BY d.created_at DESC LIMIT 1)
             ) as thumbnail,${THUMBNAIL_DOCUMENT_ID_SQL}
      FROM collections c
      ORDER BY c.name
    `);
  },

  // Visibility-aware list variants for the public landing page.  These push
  // the admin/auth/anon visibility filter into SQL so the route does not
  // load every collection and then filter in JS.
  async getAllWithThumbnailsForAdmin() {
    return await allAsync(`${thumbnailsBaseSelect()} ORDER BY c.name`);
  },

  async getWorldPublicWithThumbnails() {
    return await allAsync(`${thumbnailsBaseSelect()} WHERE c.is_world_public = 1 ORDER BY c.name`);
  },

  async getAccessibleWithThumbnails(userId) {
    return await allAsync(
      `${thumbnailsBaseSelect()}
       WHERE c.is_world_public = 1
          OR c.is_public = 1
          OR EXISTS (
            SELECT 1
            FROM user_collection_access uca
            WHERE uca.collection_id = c.id
              AND uca.user_id = ?
          )
       ORDER BY c.name`,
      [userId]
    );
  },

  async getLandingView(opts = {}) {
    const { userId = null, isAdmin = false, accessAll = false } = opts;

    if (isAdmin || accessAll) {
      return await this.getAllWithThumbnailsForAdmin();
    }

    if (!userId) {
      return await this.getWorldPublicWithThumbnails();
    }

    return await this.getAccessibleWithThumbnails(userId);
  },

  // Single-roundtrip variant of getAllWithThumbnails + per-collection grants +
  // per-collection documents.  Used by the admin collections list view to
  // avoid an N+1 over Turso (each collection previously cost three serial
  // round-trips: grants, document_collections, documents).
  async getAdminListView() {
    const collections = await allAsync(`
      SELECT c.*,
             (SELECT COUNT(*) FROM document_collections WHERE collection_id = c.id) AS document_count,
             COALESCE(
               (SELECT d.image_path FROM documents d WHERE d.id = c.preview_document_id),
               (SELECT d.image_path FROM documents d
                INNER JOIN document_collections dc ON d.id = dc.document_id
                WHERE dc.collection_id = c.id
                ORDER BY d.created_at DESC LIMIT 1)
             ) AS thumbnail,${THUMBNAIL_DOCUMENT_ID_SQL}
      FROM collections c
      ORDER BY c.name
    `);

    if (collections.length === 0) return [];

    const grants = await allAsync(`
      SELECT uca.collection_id, uca.role AS collection_role,
             u.id, u.username, u.email
      FROM user_collection_access uca
      JOIN users u ON u.id = uca.user_id
      WHERE u.status = 'active'
    `);

    const docs = await allAsync(`
      SELECT dc.collection_id, d.id, d.title, d.image_path, d.created_at
      FROM document_collections dc
      JOIN documents d ON d.id = dc.document_id
      ORDER BY d.created_at DESC
    `);

    const grantsByCollection = new Map();
    for (const g of grants) {
      const list = grantsByCollection.get(g.collection_id) || [];
      list.push({ id: g.id, username: g.username, email: g.email, collection_role: g.collection_role });
      grantsByCollection.set(g.collection_id, list);
    }

    const docsByCollection = new Map();
    for (const d of docs) {
      if (!docsByCollection.has(d.collection_id)) docsByCollection.set(d.collection_id, []);
      const list = docsByCollection.get(d.collection_id);
      if (list.length < 100) list.push({ id: d.id, title: d.title, image_path: d.image_path });
    }

    return collections.map((c) => ({
      ...c,
      grantedUsers: grantsByCollection.get(c.id) || [],
      documents: docsByCollection.get(c.id) || []
    }));
  },

  async getById(id) {
    return await getAsync('SELECT * FROM collections WHERE id = ?', [id]);
  },

  async canAccess(collectionId, userId, isAdmin, accessAll) {
    if (isAdmin || accessAll) return true;

    if (!userId) {
      // Unauthenticated: world-public only
      const result = await getAsync(`SELECT id FROM collections WHERE id = ? AND is_world_public = 1`, [collectionId]);
      return !!result;
    }

    const result = await getAsync(`
      SELECT c.id
      FROM collections c
      LEFT JOIN user_collection_access uca
        ON c.id = uca.collection_id AND uca.user_id = ?
      WHERE c.id = ?
        AND (c.is_public = 1 OR c.is_world_public = 1 OR uca.user_id IS NOT NULL)
    `, [userId, collectionId]);

    return !!result;
  },

  async create({ name, description, is_public, is_world_public, allow_export, auto_group_pages, createdBy }) {
    const result = await runAsync(
      'INSERT INTO collections (name, description, is_public, is_world_public, allow_export, auto_group_pages, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [name, description || null, is_public ? 1 : 0, is_world_public ? 1 : 0, allow_export ? 1 : 0, auto_group_pages ? 1 : 0, createdBy || null]
    );
    return result.lastInsertRowid;
  },

  async update(id, { name, description, is_public, is_world_public }) {
    await runAsync('UPDATE collections SET name = ?, description = ?, is_public = ?, is_world_public = ? WHERE id = ?',
      [name, description || null, is_public ? 1 : 0, is_world_public ? 1 : 0, id]);
  },

  async setPreviewDocument(id, documentId) {
    if (documentId != null) {
      const belongsToCollection = await getAsync(`
        SELECT 1
        FROM document_collections
        WHERE collection_id = ? AND document_id = ?
      `, [id, documentId]);
      if (!belongsToCollection) {
        throw new Error('Preview document must belong to the collection');
      }
    }
    await runAsync('UPDATE collections SET preview_document_id = ? WHERE id = ?',
      [documentId || null, id]);
  },

  async setAllowExport(id, allow) {
    await runAsync('UPDATE collections SET allow_export = ? WHERE id = ?', [allow ? 1 : 0, id]);
  },

  async setAutoGroupPages(id, enabled) {
    await runAsync('UPDATE collections SET auto_group_pages = ? WHERE id = ?', [enabled ? 1 : 0, id]);
  },

  async setSentimentEnabled(id, enabled) {
    await runAsync('UPDATE collections SET sentiment_enabled = ? WHERE id = ?', [enabled ? 1 : 0, id]);
  },

  async setDateRange(id, startYear, endYear) {
    const start = Number.isInteger(startYear) ? startYear : null;
    const end = Number.isInteger(endYear) ? endYear : null;
    if (start != null && end != null && start > end) {
      throw new Error('Date range start year must not be after the end year');
    }
    await runAsync('UPDATE collections SET date_range_start_year = ?, date_range_end_year = ? WHERE id = ?',
      [start, end, id]);
  },

  async listSentimentPriorityForBackfill() {
    return await allAsync(`
      SELECT
        c.id,
        c.name,
        c.sentiment_enabled,
        (
          SELECT COUNT(DISTINCT e.id)
          FROM entities e
          INNER JOIN citations ct ON ct.entity_id = e.id
          INNER JOIN document_collections dc ON dc.document_id = ct.document_id
          WHERE dc.collection_id = c.id
        ) AS entity_count,
        -- Entities the suggestion job could still link. Jobs no longer start
        -- after extraction, so this shows which collections are waiting
        -- (intent 261230 FR5.4).
        (
          SELECT COUNT(DISTINCT e.id)
          FROM entities e
          INNER JOIN citations ct ON ct.entity_id = e.id
          INNER JOIN document_collections dc ON dc.document_id = ct.document_id
          WHERE dc.collection_id = c.id
            AND e.authority_id IS NULL
        ) AS unlinked_entity_count,
        (
          SELECT COUNT(*)
          FROM authority_suggestion_jobs asj
          WHERE asj.collection_id = c.id
            AND asj.status IN ('queued', 'running')
        ) > 0 AS has_pending_suggestion_job
      FROM collections c
      ORDER BY c.sentiment_enabled DESC, c.name COLLATE NOCASE ASC
    `);
  },

  async delete(id) {
    return await runAsync('DELETE FROM collections WHERE id = ?', [id]);
  }
};

const documentCollections = {
  getByDocumentId(documentId) {
    return all(`
      SELECT c.* FROM collections c
      INNER JOIN document_collections dc ON c.id = dc.collection_id
      WHERE dc.document_id = ?
      ORDER BY c.name
    `, [documentId]);
  },

  getByCollectionId(collectionId) {
    return all(`
      SELECT dc.document_id FROM document_collections dc
      WHERE dc.collection_id = ?
    `, [collectionId]);
  },

  setForDocument(documentId, collectionIds) {
    const ids = (collectionIds || []).map(Number).filter(Number.isInteger);
    withExclusiveLockSync(() => {
      run('DELETE FROM document_collections WHERE document_id = ?', [documentId]);
      for (const cid of ids) {
        run('INSERT OR IGNORE INTO document_collections (document_id, collection_id) VALUES (?, ?)', [documentId, cid]);
      }
    });
  }
};

const documentCollectionsAsync = {
  async getByDocumentId(documentId) {
    return await allAsync(`
      SELECT c.* FROM collections c
      INNER JOIN document_collections dc ON c.id = dc.collection_id
      WHERE dc.document_id = ?
      ORDER BY c.name
    `, [documentId]);
  },

  async getByCollectionId(collectionId) {
    return await allAsync(`
      SELECT dc.document_id FROM document_collections dc
      WHERE dc.collection_id = ?
    `, [collectionId]);
  },

  async countByCollectionId(collectionId) {
    const row = await getAsync(`
      SELECT COUNT(*) AS count
      FROM document_collections
      WHERE collection_id = ?
    `, [collectionId]);
    return row ? Number(row.count || 0) : 0;
  },

  async hasDocumentInCollection(collectionId, documentId) {
    const row = await getAsync(`
      SELECT 1
      FROM document_collections
      WHERE collection_id = ? AND document_id = ?
      LIMIT 1
    `, [collectionId, documentId]);
    return !!row;
  },

  async getCollectionsForDocumentIds(documentIds) {
    const ids = [...new Set((documentIds || []).map(Number).filter(Number.isInteger))];
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    return await allAsync(`
      SELECT
        dc.document_id,
        c.*
      FROM document_collections dc
      INNER JOIN collections c ON c.id = dc.collection_id
      WHERE dc.document_id IN (${placeholders})
      ORDER BY dc.document_id, c.name
    `, ids);
  },

  // Returns the union of the curated coverage ranges of every collection the
  // document belongs to, as { startYear, endYear } (either side may be null),
  // or null when no containing collection declares a range. Union rather than
  // intersection: a document in two collections is plausibly datable to
  // either span, and the range is a disambiguation hint, not a constraint.
  async getDateRangeForDocument(documentId) {
    const row = await getAsync(`
      SELECT MIN(c.date_range_start_year) AS start_year,
             MAX(c.date_range_end_year) AS end_year
      FROM collections c
      INNER JOIN document_collections dc ON dc.collection_id = c.id
      WHERE dc.document_id = ?
        AND (c.date_range_start_year IS NOT NULL OR c.date_range_end_year IS NOT NULL)
    `, [documentId]);
    if (!row || (row.start_year == null && row.end_year == null)) return null;
    return { startYear: row.start_year ?? null, endYear: row.end_year ?? null };
  },

  // Returns the distinct collection ids that contain the given document.
  // Used by the entity-authoring / relationship-authoring routes in PR 4 to
  // resolve "which collections govern this transcript's document?" — the
  // POST handler then checks the user's manager role on at least one of
  // those collections before allowing manual entity creation.
  async listCollectionIdsForDocument(documentId) {
    const rows = await allAsync(`
      SELECT collection_id
      FROM document_collections
      WHERE document_id = ?
    `, [documentId]);
    return rows.map(r => r.collection_id);
  },

  // Returns the distinct collection ids that contain at least one document
  // the entity is cited in. The curator-access predicate uses this to
  // answer "which collections govern mutation rights on this entity?" —
  // entities live in documents (via citations), not collections directly,
  // so the chain runs entity → citations.document_id → document_collections.
  async listCollectionIdsForEntity(entityId) {
    const rows = await allAsync(`
      SELECT DISTINCT dc.collection_id
      FROM citations c
      INNER JOIN document_collections dc ON dc.document_id = c.document_id
      WHERE c.entity_id = ?
    `, [entityId]);
    return rows.map(r => r.collection_id);
  },

  // Returns the distinct collection ids that contain at least one
  // sentiment_annotations row with target_kind='phrase' and a normalized
  // target_phrase equal to the supplied normalizedPhrase. The curator-access
  // predicate uses this to answer "which collections does this phrase
  // appear in?" so it can intersect against the user's manager-or-higher
  // collections.
  //
  // The phrase comparison matches the normalization the existing admin
  // promote-to-entity handler uses (see
  // routes/admin-sentiment-phrase-targets.js and
  // database/models/sentiment.js normalizePhraseSql) — LOWER + RTRIM
  // trailing punctuation (.,;:!?). Callers should pass the phrase already
  // normalized via db.normalizeSentimentPhrase so the JS-side and SQL-side
  // normalizations agree.
  //
  // Per docs/superpowers/specs/2026-06-26-collection-scoped-knowledge-workbench-design.md
  // § "Phrase-target scope" and § "Phrase-target promotion blast radius",
  // this is the security-critical lookup for PR 4's scoped UPDATE.
  async listCollectionsWithPhraseAnnotation(normalizedPhrase) {
    // Route through the shared SQL normalizer so any drift in the JS side
    // (db.normalizeSentimentPhrase) automatically applies here. Keeping the
    // two aligned is security-critical: the predicate's authorization set
    // must equal the actual UPDATE target set for phrase-target promote.
    const rows = await allAsync(`
      SELECT DISTINCT dc.collection_id
      FROM sentiment_annotations sa
      INNER JOIN document_collections dc ON dc.document_id = sa.document_id
      WHERE sa.target_kind = 'phrase'
        AND ${normalizePhraseSql('sa.target_phrase')} = ?
    `, [normalizedPhrase]);
    return rows.map(r => r.collection_id);
  },

  async setForDocument(documentId, collectionIds) {
    const ids = (collectionIds || []).map(Number).filter(Number.isInteger);
    await withExclusiveLock(async () => {
      await runAsync('DELETE FROM document_collections WHERE document_id = ?', [documentId]);
      for (const cid of ids) {
        await runAsync('INSERT OR IGNORE INTO document_collections (document_id, collection_id) VALUES (?, ?)', [documentId, cid]);
      }
    });
    await saveDatabase();
  },

  async add(documentId, collectionId) {
    await runAsync('INSERT OR IGNORE INTO document_collections (document_id, collection_id) VALUES (?, ?)', [documentId, collectionId]);
  },

  async remove(documentId, collectionId) {
    await runAsync('DELETE FROM document_collections WHERE document_id = ? AND collection_id = ?', [documentId, collectionId]);
  }
};

const userCollectionAccess = {
  getByUserId(userId) {
    return all(`
      SELECT c.* FROM collections c
      INNER JOIN user_collection_access uca ON c.id = uca.collection_id
      WHERE uca.user_id = ?
      ORDER BY c.name
    `, [userId]);
  },

  getIdsByUserId(userId) {
    return all('SELECT collection_id FROM user_collection_access WHERE user_id = ?', [userId])
      .map(r => r.collection_id);
  },

  getByCollectionId(collectionId) {
    return all(`
      SELECT u.id, u.username, u.email, u.role
      FROM users u
      INNER JOIN user_collection_access uca ON u.id = uca.user_id
      WHERE uca.collection_id = ?
      ORDER BY u.username
    `, [collectionId]);
  },

  grant(userId, collectionId) {
    try {
      run('INSERT OR IGNORE INTO user_collection_access (user_id, collection_id) VALUES (?, ?)', [userId, collectionId]);
    } catch (e) {}
  },

  revoke(userId, collectionId) {
    run('DELETE FROM user_collection_access WHERE user_id = ? AND collection_id = ?', [userId, collectionId]);
  },

  setForUser(userId, collectionIds) {
    const ids = (collectionIds || []).map(Number).filter(Number.isInteger);
    withExclusiveLockSync(() => {
      run('DELETE FROM user_collection_access WHERE user_id = ?', [userId]);
      for (const cid of ids) {
        run('INSERT OR IGNORE INTO user_collection_access (user_id, collection_id) VALUES (?, ?)', [userId, cid]);
      }
    });
  }
};

const userCollectionAccessAsync = {
  async getIdsByUserId(userId) {
    const rows = await allAsync('SELECT collection_id FROM user_collection_access WHERE user_id = ?', [userId]);
    return rows.map(r => r.collection_id);
  },

  async getWithRolesByUserId(userId) {
    return await allAsync('SELECT collection_id, role FROM user_collection_access WHERE user_id = ?', [userId]);
  },

  async getRoleForUser(userId, collectionId) {
    const row = await getAsync('SELECT role FROM user_collection_access WHERE user_id = ? AND collection_id = ?', [userId, collectionId]);
    return row ? row.role : null;
  },

  async getByCollectionId(collectionId) {
    return await allAsync(`
      SELECT u.id, u.username, u.email, u.role AS system_role, uca.role AS collection_role
      FROM users u
      INNER JOIN user_collection_access uca ON u.id = uca.user_id
      WHERE uca.collection_id = ?
      ORDER BY u.username
    `, [collectionId]);
  },

  async countByCollectionId(collectionId) {
    const row = await getAsync(`
      SELECT COUNT(*) AS count
      FROM user_collection_access
      WHERE collection_id = ?
    `, [collectionId]);
    return row ? Number(row.count || 0) : 0;
  },

  async setForUser(userId, collectionIds) {
    const ids = (collectionIds || []).map(Number).filter(Number.isInteger);
    await withExclusiveLock(async () => {
      await runAsync('DELETE FROM user_collection_access WHERE user_id = ?', [userId]);
      for (const cid of ids) {
        await runAsync('INSERT OR IGNORE INTO user_collection_access (user_id, collection_id, role) VALUES (?, ?, ?)', [userId, cid, 'viewer']);
      }
    });
    await saveDatabase();
  },

  async setForUserWithRoles(userId, collectionRoles) {
    const entries = Object.entries(collectionRoles || {}).map(([cid, role]) => [
      parseInt(cid),
      ROLE_HIERARCHY[role] ? role : 'viewer'
    ]).filter(([cid]) => Number.isInteger(cid));
    await withExclusiveLock(async () => {
      await runAsync('DELETE FROM user_collection_access WHERE user_id = ?', [userId]);
      for (const [cid, role] of entries) {
        await runAsync('INSERT OR IGNORE INTO user_collection_access (user_id, collection_id, role) VALUES (?, ?, ?)', [userId, cid, role]);
      }
    });
    await saveDatabase();
  },

  async grant(userId, collectionId, role) {
    const safeRole = ROLE_HIERARCHY[role] ? role : 'viewer';
    try {
      const existing = await getAsync('SELECT role FROM user_collection_access WHERE user_id = ? AND collection_id = ?', [userId, collectionId]);
      if (existing) {
        await runAsync('UPDATE user_collection_access SET role = ? WHERE user_id = ? AND collection_id = ?', [safeRole, userId, collectionId]);
      } else {
        await runAsync('INSERT INTO user_collection_access (user_id, collection_id, role) VALUES (?, ?, ?)', [userId, collectionId, safeRole]);
      }
    } catch (e) {}
  },

  async revoke(userId, collectionId) {
    await runAsync('DELETE FROM user_collection_access WHERE user_id = ? AND collection_id = ?', [userId, collectionId]);
  },

  async getManagerCollectionIds(userId) {
    const rows = await allAsync("SELECT collection_id FROM user_collection_access WHERE user_id = ? AND role = 'manager'", [userId]);
    return rows.map(r => r.collection_id);
  },

  async getEditableCollectionIds(userId) {
    const rows = await allAsync("SELECT collection_id FROM user_collection_access WHERE user_id = ? AND role IN ('editor', 'manager')", [userId]);
    return rows.map(r => r.collection_id);
  },

  async getManagerCollectionIdForDocument(userId, documentId) {
    const row = await getAsync(`
      SELECT uca.collection_id FROM user_collection_access uca
      INNER JOIN document_collections dc ON dc.collection_id = uca.collection_id
      WHERE uca.user_id = ? AND dc.document_id = ? AND uca.role = 'manager'
      LIMIT 1
    `, [userId, documentId]);
    return row ? row.collection_id : null;
  },

  async hasRoleOnDocumentCollections(userId, documentId, minRole) {
    const row = await getAsync(`
      SELECT uca.role FROM user_collection_access uca
      INNER JOIN document_collections dc ON dc.collection_id = uca.collection_id
      WHERE uca.user_id = ? AND dc.document_id = ?
      ORDER BY CASE uca.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END DESC
      LIMIT 1
    `, [userId, documentId]);
    return row ? roleAtLeast(row.role, minRole) : false;
  }
};

const ROLE_HIERARCHY = { viewer: 1, editor: 2, manager: 3 };

function roleAtLeast(userRole, minRole) {
  return (ROLE_HIERARCHY[userRole] || 0) >= (ROLE_HIERARCHY[minRole] || 0);
}

function normalizeCollectionIds(collectionIds) {
  if (!Array.isArray(collectionIds)) return [];
  return [...new Set(collectionIds.map(Number).filter(Number.isInteger))];
}

function parseInviteCollectionIds(value) {
  if (!value) return [];
  try {
    return normalizeCollectionIds(JSON.parse(value));
  } catch {
    return [];
  }
}


  return {
    collections,
    collectionsAsync,
    documentCollections,
    documentCollectionsAsync,
    userCollectionAccess,
    userCollectionAccessAsync,
    normalizeCollectionIds,
    parseInviteCollectionIds
  };
};
