'use strict';

// Regression tests for #72 image delivery (intent 261220-iiif-images-panel,
// requirements FR2.1–FR2.3, FR3 and FR4.2). Every page that renders a stored
// page image must render a Bartelby proxy URL for an IIIF page image, so no
// HTML response carries the upstream origin, and the Content-Security-Policy
// `img-src` stays `'self' data:` (docs/development-principles.md "Access
// predicates fail closed"; DEPLOY.md).
//
// The IIIF origin is an in-process stub origin set through UBC_OC_IMAGE_BASE
// before the app loads; no request is made to it here, so nothing listens on
// it. Logins are rate-limited, so the admin logs in once for the file.

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret-for-jest-only-32ch';
process.env.DISABLE_BACKGROUND_WORKER = '1';
process.env.DATABASE_DRIVER = 'sqljs';
process.env.STORAGE_DRIVER = 'local';

const bcrypt = require('bcryptjs');
const request = require('supertest');

const STUB_ORIGIN = 'http://127.0.0.1:45991';
const STUB_HOST = '127.0.0.1:45991';
const PASSWORD = 'password123!';

function extractCsrfToken(html) {
  const match = html.match(/name="_csrf"\s+value="([^"]+)"/) || html.match(/meta name="csrf-token" content="([^"]+)"/);
  return match ? match[1] : null;
}

async function login(agent, username) {
  const page = await agent.get('/login');
  const res = await agent
    .post('/login')
    .type('form')
    .send({ username, password: PASSWORD, _csrf: extractCsrfToken(page.text) });
  expect(res.status).toBe(302);
}

function iiifUrl(page) {
  return `${STUB_ORIGIN}/image/cdm.test.1-0000001.000${page}/full/2000,/0/default.jpg`;
}

describe('IIIF image delivery', () => {
  let app;
  let db;
  let admin;
  const ids = {};

  beforeAll(async () => {
    process.env.UBC_OC_IMAGE_BASE = STUB_ORIGIN;
    jest.resetModules();
    const server = require('../../server');
    await server.initApp();
    app = server.app;
    db = require('../../database/db');

    await db.usersAsync.create({
      username: 'iiifdeliveryadmin',
      email: 'iiifdeliveryadmin@example.com',
      passwordHash: bcrypt.hashSync(PASSWORD, 4),
      role: 'admin',
      status: 'active',
      accessAll: false,
      canUseSystemApiKeys: false
    });

    ids.iiifCollection = await db.collectionsAsync.create({
      name: 'IIIF Delivery Collection',
      description: null,
      is_public: false,
      is_world_public: true,
      allow_export: false,
      auto_group_pages: false,
      createdBy: null
    });
    ids.uploadsCollection = await db.collectionsAsync.create({
      name: 'Uploads Delivery Collection',
      description: null,
      is_public: false,
      is_world_public: true,
      allow_export: false,
      auto_group_pages: false,
      createdBy: null
    });

    ids.iiifDoc = await db.documentsAsync.create({
      title: 'IIIF Delivery Letter',
      date_created: null,
      description: null,
      image_path: iiifUrl(0),
      metadata: { additional_pages: [iiifUrl(1), iiifUrl(2)] }
    });
    await db.documentCollectionsAsync.setForDocument(ids.iiifDoc, [ids.iiifCollection]);
    await db.transcriptsAsync.create({
      document_id: ids.iiifDoc,
      content: 'IIIF delivery transcript body.',
      transcriber: 'manual',
      version: 1,
      notes: null,
      is_best: true,
      created_by_user_id: null
    });

    ids.uploadsDoc = await db.documentsAsync.create({
      title: 'Uploads Delivery Letter',
      date_created: null,
      description: null,
      image_path: '/uploads/delivery-local_abc123.jpg',
      metadata: {}
    });
    await db.documentCollectionsAsync.setForDocument(ids.uploadsDoc, [ids.uploadsCollection]);

    admin = request.agent(app);
    await login(admin, 'iiifdeliveryadmin');
  }, 60_000);

  afterAll(() => {
    delete process.env.UBC_OC_IMAGE_BASE;
  });

  function expectNoUpstream(html) {
    expect(html).not.toContain(STUB_ORIGIN);
    expect(html).not.toContain(STUB_HOST);
  }

  // ── FR2.1, FR2.2: every page renders proxy URLs ──────────────────────────
  it('the document reader renders full-size proxy URLs for every page', async () => {
    const res = await admin.get(`/documents/${ids.iiifDoc}`);
    expect(res.status).toBe(200);
    expectNoUpstream(res.text);
    expect(res.text).toContain(`src="/iiif-images/${ids.iiifDoc}/1"`);
    expect(res.text).toContain(`data-src="/iiif-images/${ids.iiifDoc}/2"`);
    expect(res.text).toContain(`data-src="/iiif-images/${ids.iiifDoc}/3"`);
  });

  it.each([
    ['the collection documents page', () => `/collections/${ids.iiifCollection}`],
    ['advanced search', () => `/search/advanced?collection=${ids.iiifCollection}`],
    ['the admin documents page', () => '/admin/documents'],
    ['the manage documents list', () => `/manage/collections/${ids.iiifCollection}/documents`]
  ])('%s renders the thumb proxy URL and no upstream origin', async (_label, path) => {
    const res = await admin.get(path());
    expect(res.status).toBe(200);
    expectNoUpstream(res.text);
    expect(res.text).toContain(`/iiif-images/${ids.iiifDoc}/1?size=thumb`);
  });

  it('the collections shelf renders the collection thumbnail through the proxy', async () => {
    const res = await admin.get('/');
    expect(res.status).toBe(200);
    expectNoUpstream(res.text);
    expect(res.text).toContain(`src="/iiif-images/${ids.iiifDoc}/1?size=thumb"`);
  });

  it('the admin Collections page and its preview panel render thumb proxy URLs', async () => {
    const res = await admin.get('/admin/collections');
    expect(res.status).toBe(200);
    expectNoUpstream(res.text);
    expect(res.text).toContain(`data-src="/iiif-images/${ids.iiifDoc}/1?size=thumb"`);
  });

  // ── FR2.3: /uploads images are delivered as before ───────────────────────
  it('leaves an /uploads image path unchanged', async () => {
    const doc = await admin.get(`/documents/${ids.uploadsDoc}`);
    expect(doc.status).toBe(200);
    expect(doc.text).toContain('src="/uploads/delivery-local_abc123.jpg"');
    const list = await admin.get(`/collections/${ids.uploadsCollection}`);
    expect(list.text).toContain('src="/uploads/delivery-local_abc123.jpg"');
  });

  // ── FR2.2 fail-closed: a collection thumbnail without its document id ────
  it('drops an IIIF collection thumbnail it cannot map to a document', async () => {
    const { normalizeCollectionAssetsForDelivery } = require('../../utils/document-assets');
    const mapped = await normalizeCollectionAssetsForDelivery({ id: 1, thumbnail: iiifUrl(0), thumbnail_document_id: 42 });
    expect(mapped.thumbnail).toBe('/iiif-images/42/1?size=thumb');
    const unmapped = await normalizeCollectionAssetsForDelivery({ id: 1, thumbnail: iiifUrl(0) });
    expect(unmapped.thumbnail).toBeNull();
  });

  // ── FR3: the security policy stays self-only ─────────────────────────────
  it('keeps the img-src directive exactly self and data:', async () => {
    const res = await admin.get(`/documents/${ids.iiifDoc}`);
    const imgSrc = (res.headers['content-security-policy'] || '')
      .split(';').map((d) => d.trim()).find((d) => d.startsWith('img-src '));
    expect(imgSrc).toBe("img-src 'self' data:");
  });

  // ── FR4.2: the importer and the proxy read the same setting ──────────────
  it('the importer builds page URLs on the configured origin', () => {
    const { buildItemImageUrl } = require('../../utils/iiif/sources/ubc-oc');
    expect(buildItemImageUrl('test', '1.0000001', 0, '2000,'))
      .toBe(`${STUB_ORIGIN}/image/cdm.test.1-0000001.0000/full/2000,/0/default.jpg`);
  });

  it('the proxy refuses a stored URL on the default origin once the setting changes', async () => {
    const docId = await db.documentsAsync.create({
      title: 'Default Origin Letter',
      date_created: null,
      description: null,
      image_path: 'https://iiif.library.ubc.ca/image/cdm.test.1-0000001.0000/full/2000,/0/default.jpg',
      metadata: {}
    });
    await db.documentCollectionsAsync.setForDocument(docId, [ids.iiifCollection]);
    const res = await admin.get(`/iiif-images/${docId}/1`);
    expect(res.status).toBe(404);
  });
});
