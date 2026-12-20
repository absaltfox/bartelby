'use strict';

// Regression tests for the IIIF image proxy (#72; intent
// 261220-iiif-images-panel, requirements FR1.1–FR1.7, FR4.2, NFR1 and NFR2).
//
// The app is the real one, booted through initApp() on in-memory sql.js. Only
// the IIIF host is a stub: an in-process http server on 127.0.0.1 whose
// handler each test sets, with UBC_OC_IMAGE_BASE pointed at it before the app
// modules load. Nothing here contacts the real UBC host.
//
// The 15-second limits are lowered through the proxy module's exported
// `settings` so the timeout paths run in well under a second; the behaviour is
// the same at any value. The 25 MB limit and the cap of 8 run at their real
// values. Logins are rate-limited (20 per 15 minutes), so each user logs in
// once for the whole file.

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret-for-jest-only-32ch';
process.env.DISABLE_BACKGROUND_WORKER = '1';
process.env.DATABASE_DRIVER = 'sqljs';
process.env.STORAGE_DRIVER = 'local';

const http = require('http');
const zlib = require('zlib');
const express = require('express');
const bcrypt = require('bcryptjs');
const request = require('supertest');

const PASSWORD = 'password123!';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('stub-jpeg-bytes')]);

function extractCsrfToken(html) {
  const match = html.match(/name="_csrf"\s+value="([^"]+)"/) || html.match(/meta name="csrf-token" content="([^"]+)"/);
  return match ? match[1] : null;
}

function mergeCookies(jar, res) {
  for (const raw of res.headers['set-cookie'] || []) {
    const pair = raw.split(';')[0];
    const eq = pair.indexOf('=');
    jar[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return jar;
}

function jarString(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}

function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    (function check() {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(check, 10);
    })();
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('IIIF image proxy', () => {
  let app;
  let appServer;
  let appPort;
  let stub;
  let stubOrigin;
  let db;
  let stubHandler = null;
  const stubRequests = [];
  const openStubResponses = new Set();
  const openClientRequests = new Set();
  const ids = {};
  const cookies = {};
  let defaultSettings;

  function proxyModule() {
    return require('../../utils/iiif-image-proxy');
  }

  function pageUrl(name, page) {
    return `${stubOrigin}/image/cdm.test.1-0000001.${name}.000${page}/full/2000,/0/default.jpg`;
  }

  // A raw client, so a test can read a truncated body or abort mid-stream.
  function openRequest(path, { cookie, method = 'GET', headers = {} } = {}) {
    let req;
    const done = new Promise((resolve) => {
      req = http.request({
        host: '127.0.0.1',
        port: appPort,
        path,
        method,
        agent: false,
        headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) }
      }, (res) => {
        let bytes = 0;
        res.on('data', (chunk) => { bytes += chunk.length; });
        res.on('error', () => {});
        res.on('close', () => resolve({ status: res.statusCode, headers: res.headers, bytes, complete: res.complete }));
      });
      req.on('error', (error) => resolve({ error }));
      req.on('close', () => openClientRequests.delete(req));
      req.end();
    });
    openClientRequests.add(req);
    return { req, done };
  }

  async function login(username) {
    const page = await request(appServer).get('/login');
    const jar = mergeCookies({}, page);
    const res = await request(appServer)
      .post('/login')
      .set('Cookie', jarString(jar))
      .type('form')
      .send({ username, password: PASSWORD, _csrf: extractCsrfToken(page.text) });
    expect(res.status).toBe(302);
    return jarString(mergeCookies(jar, res));
  }

  function get(path, cookie) {
    const req = request(appServer).get(path);
    return cookie ? req.set('Cookie', cookie) : req;
  }

  beforeAll(async () => {
    stub = http.createServer((req, res) => {
      stubRequests.push({ method: req.method, url: req.url, headers: req.headers });
      openStubResponses.add(res);
      res.on('close', () => openStubResponses.delete(res));
      res.on('error', () => {});
      if (stubHandler) return stubHandler(req, res);
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': String(JPEG.length),
        'X-Upstream-Secret': 'do-not-forward',
        'Set-Cookie': 'upstream=1',
        ETag: '"upstream-etag"'
      });
      return res.end(req.method === 'HEAD' ? undefined : JPEG);
    });
    await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
    stubOrigin = `http://127.0.0.1:${stub.address().port}`;
    process.env.UBC_OC_IMAGE_BASE = stubOrigin;

    jest.resetModules();
    const server = require('../../server');
    await server.initApp();
    app = server.app;
    db = require('../../database/db');
    appServer = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => appServer.once('listening', resolve));
    appPort = appServer.address().port;

    async function createUser(username, role) {
      return db.usersAsync.create({
        username,
        email: `${username}@example.com`,
        passwordHash: bcrypt.hashSync(PASSWORD, 4),
        role,
        status: 'active',
        accessAll: false,
        canUseSystemApiKeys: false
      });
    }

    await createUser('iiifproxyadmin', 'admin');
    const viewerId = await createUser('iiifproxyviewer', 'user');
    await createUser('iiifproxyoutsider', 'user');

    const collectionId = await db.collectionsAsync.create({
      name: 'IIIF Proxy Private Collection',
      description: null,
      is_public: false,
      is_world_public: false,
      allow_export: false,
      auto_group_pages: false,
      createdBy: null
    });
    await db.userCollectionAccessAsync.grant(viewerId, collectionId, 'viewer');

    async function createDoc(name, imagePath, additionalPages) {
      const id = await db.documentsAsync.create({
        title: `IIIF proxy ${name}`,
        date_created: null,
        description: null,
        image_path: imagePath,
        metadata: additionalPages ? { additional_pages: additionalPages } : {}
      });
      await db.documentCollectionsAsync.setForDocument(id, [collectionId]);
      return id;
    }

    // Pages 1, 2 and 4 are IIIF page images; page 3's stored value is empty.
    ids.iiif = await createDoc('iiif', pageUrl('a', 0), [pageUrl('a', 1), '', pageUrl('a', 3)]);
    ids.uploads = await createDoc('uploads', '/uploads/iiif-proxy-local_abc123.jpg', null);
    ids.offOrigin = await createDoc('off-origin', 'https://example.test/image/x/full/2000,/0/default.jpg', null);
    const stubPort = stub.address().port;
    const tail = '/image/cdm.test.1-0000001.0000/full/2000,/0/default.jpg';
    ids.lookAlike = await createDoc('look-alike', `http://127.0.0.1.evil.test:${stubPort}${tail}`, [
      `http://127.0.0.1:${stubPort}@evil.test${tail}`,
      `https://127.0.0.1:${stubPort}${tail}`,
      `http://127.0.0.1:${stubPort + 1}${tail}`
    ]);

    cookies.admin = await login('iiifproxyadmin');
    cookies.viewer = await login('iiifproxyviewer');
    cookies.outsider = await login('iiifproxyoutsider');
  }, 60_000);

  beforeEach(() => {
    stubRequests.length = 0;
    stubHandler = null;
    try {
      const { settings } = proxyModule();
      defaultSettings = defaultSettings || { ...settings };
    } catch (err) {
      defaultSettings = null;
    }
  });

  afterEach(async () => {
    for (const req of openClientRequests) req.destroy();
    for (const res of openStubResponses) res.destroy();
    if (defaultSettings) Object.assign(proxyModule().settings, defaultSettings);
  });

  afterAll(async () => {
    delete process.env.UBC_OC_IMAGE_BASE;
    if (appServer) {
      appServer.closeAllConnections();
      await new Promise((resolve) => appServer.close(resolve));
    }
    if (stub) {
      stub.closeAllConnections();
      await new Promise((resolve) => stub.close(resolve));
    }
  });

  // ── FR1.1, FR1.2: access allowed ─────────────────────────────────────────
  describe('serving an image', () => {
    it('streams the stored page with nosniff, the /uploads cache policy and an allow-listed type', async () => {
      const res = await get(`/iiif-images/${ids.iiif}/1`, cookies.admin).buffer(true).parse((r, cb) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
      expect(res.status).toBe(200);
      expect(Buffer.compare(res.body, JPEG)).toBe(0);
      expect(res.headers['content-type']).toBe('image/jpeg');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cache-control']).toBe('private, max-age=86400');
      expect(stubRequests).toHaveLength(1);
      expect(stubRequests[0].url).toBe('/image/cdm.test.1-0000001.a.0000/full/2000,/0/default.jpg');
    });

    it('passes no upstream header except the type and a known length (NFR1)', async () => {
      const res = await get(`/iiif-images/${ids.iiif}/1`, cookies.admin);
      expect(res.status).toBe(200);
      expect(res.headers['x-upstream-secret']).toBeUndefined();
      expect(res.headers.etag).not.toBe('"upstream-etag"');
      expect(String(res.headers['set-cookie'] || '')).not.toContain('upstream=1');
      expect(res.headers['content-length']).toBe(String(JPEG.length));
    });

    it('forwards no cookie, session or authorization header upstream (FR1.3)', async () => {
      const res = await get(`/iiif-images/${ids.iiif}/1`, cookies.admin).set('Authorization', 'Bearer viewer-token');
      expect(res.status).toBe(200);
      expect(stubRequests[0].headers.cookie).toBeUndefined();
      expect(stubRequests[0].headers.authorization).toBeUndefined();
    });

    it('serves a later page to a viewer with collection access', async () => {
      const res = await get(`/iiif-images/${ids.iiif}/2`, cookies.viewer);
      expect(res.status).toBe(200);
      expect(stubRequests[0].url).toBe('/image/cdm.test.1-0000001.a.0001/full/2000,/0/default.jpg');
      const res4 = await get(`/iiif-images/${ids.iiif}/4`, cookies.viewer);
      expect(res4.status).toBe(200);
      expect(stubRequests[1].url).toBe('/image/cdm.test.1-0000001.a.0003/full/2000,/0/default.jpg');
    });

    it('asks the IIIF server for the 400-wide size for ?size=thumb (FR1.5)', async () => {
      const res = await get(`/iiif-images/${ids.iiif}/1?size=thumb`, cookies.admin);
      expect(res.status).toBe(200);
      expect(stubRequests[0].url).toBe('/image/cdm.test.1-0000001.a.0000/full/400,/0/default.jpg');
    });

    it('answers an unknown size as full (FR1.5)', async () => {
      const res = await get(`/iiif-images/${ids.iiif}/1?size=huge`, cookies.admin);
      expect(res.status).toBe(200);
      expect(stubRequests[0].url).toBe('/image/cdm.test.1-0000001.a.0000/full/2000,/0/default.jpg');
    });
  });

  // ── FR1.2: access follows the document, checked before anything else ─────
  describe('access', () => {
    it('redirects an anonymous viewer to sign in and makes no upstream request', async () => {
      const res = await get(`/iiif-images/${ids.iiif}/1`);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('/login');
      expect(stubRequests).toHaveLength(0);
    });

    it('answers 403 to a signed-in viewer without access and makes no upstream request', async () => {
      const res = await get(`/iiif-images/${ids.iiif}/1`, cookies.outsider);
      expect(res.status).toBe(403);
      expect(stubRequests).toHaveLength(0);
    });

    it('answers a viewer without access the same way whether or not the page exists', async () => {
      const past = await get(`/iiif-images/${ids.iiif}/99`, cookies.outsider);
      const bad = await get(`/iiif-images/${ids.iiif}/abc`, cookies.outsider);
      expect(past.status).toBe(403);
      expect(bad.status).toBe(403);
      expect(stubRequests).toHaveLength(0);
    });
  });

  // ── FR1.7, FR1.3: page, document and origin checks answer 404 ────────────
  describe('refusals before any upstream request', () => {
    it.each(['999999', '0', 'abc', '-1'])('answers 404 for document id %p', async (docId) => {
      const res = await get(`/iiif-images/${docId}/1`, cookies.admin);
      expect(res.status).toBe(404);
      expect(stubRequests).toHaveLength(0);
    });

    it.each(['0', '-1', 'abc', '1.5', '5', '3'])('answers 404 for page %p', async (page) => {
      const res = await get(`/iiif-images/${ids.iiif}/${page}`, cookies.admin);
      expect(res.status).toBe(404);
      expect(stubRequests).toHaveLength(0);
    });

    it('answers 404 for an /uploads page', async () => {
      const res = await get(`/iiif-images/${ids.uploads}/1`, cookies.admin);
      expect(res.status).toBe(404);
      expect(stubRequests).toHaveLength(0);
    });

    it('answers 404 for a stored URL on another origin', async () => {
      const res = await get(`/iiif-images/${ids.offOrigin}/1`, cookies.admin);
      expect(res.status).toBe(404);
      expect(stubRequests).toHaveLength(0);
    });

    it.each([1, 2, 3, 4])('answers 404 for look-alike origin %p (host suffix, userinfo, scheme, port)', async (page) => {
      const res = await get(`/iiif-images/${ids.lookAlike}/${page}`, cookies.admin);
      expect(res.status).toBe(404);
      expect(stubRequests).toHaveLength(0);
    });

    it('takes no URL from the request', async () => {
      const res = await get(`/iiif-images/${ids.offOrigin}/1?url=${encodeURIComponent(stubOrigin + '/x.jpg')}`, cookies.admin);
      expect(res.status).toBe(404);
      expect(stubRequests).toHaveLength(0);
    });
  });

  // ── FR1.4: upstream failures before any byte is sent ─────────────────────
  describe('upstream failures', () => {
    it('does not follow an upstream redirect (502)', async () => {
      stubHandler = (req, res) => {
        res.writeHead(302, { Location: `${stubOrigin}/elsewhere.jpg` });
        res.end();
      };
      const res = await get(`/iiif-images/${ids.iiif}/1`, cookies.admin);
      expect(res.status).toBe(502);
      expect(stubRequests).toHaveLength(1);
    });

    it.each([
      ['a non-image type', 'text/html; charset=utf-8'],
      ['SVG', 'image/svg+xml'],
      ['no type', null]
    ])('refuses %s (502)', async (_label, type) => {
      stubHandler = (req, res) => {
        res.writeHead(200, type ? { 'Content-Type': type } : {});
        res.end('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      };
      const res = await get(`/iiif-images/${ids.iiif}/1`, cookies.admin);
      expect(res.status).toBe(502);
      expect(res.text || '').not.toContain('svg');
    });

    it('accepts an allow-listed type with parameters and any case', async () => {
      stubHandler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'IMAGE/PNG; foo=bar' });
        res.end(JPEG);
      };
      const res = await get(`/iiif-images/${ids.iiif}/1`, cookies.admin);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/png');
    });

    it('answers an upstream 404 as 404', async () => {
      stubHandler = (req, res) => { res.writeHead(404); res.end('not found upstream'); };
      const res = await get(`/iiif-images/${ids.iiif}/1`, cookies.admin);
      expect(res.status).toBe(404);
      expect(res.text || '').not.toContain('not found upstream');
    });

    it('answers an upstream 500 as 502 without echoing the upstream', async () => {
      stubHandler = (req, res) => { res.writeHead(500); res.end('upstream exploded'); };
      const res = await get(`/iiif-images/${ids.iiif}/1`, cookies.admin);
      expect(res.status).toBe(502);
      expect(res.text || '').not.toContain('upstream exploded');
      expect(res.text || '').not.toContain(stubOrigin);
    });

    it('answers 502 when the upstream sends no headers in time', async () => {
      proxyModule().settings.timeoutMs = 200;
      stubHandler = () => {}; // never answers
      const res = await get(`/iiif-images/${ids.iiif}/1`, cookies.admin);
      expect(res.status).toBe(502);
      await waitFor(() => proxyModule().slotPool.inUse() === 0);
    });

    it('answers 502 up front for an over-limit Content-Length', async () => {
      const { settings } = proxyModule();
      stubHandler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': String(settings.maxBytes + 1) });
        res.write(Buffer.alloc(1024));
      };
      const res = await get(`/iiif-images/${ids.iiif}/1`, cookies.admin);
      expect(res.status).toBe(502);
      await waitFor(() => proxyModule().slotPool.inUse() === 0);
    });

    it('cuts an over-limit stream with no length before more than the limit reaches the client', async () => {
      const { settings } = proxyModule();
      expect(settings.maxBytes).toBe(25 * 1024 * 1024);
      const chunk = Buffer.alloc(64 * 1024, 7);
      const total = settings.maxBytes + 2 * 1024 * 1024;
      stubHandler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        let sent = 0;
        (function pump() {
          while (sent < total && !res.destroyed) {
            sent += chunk.length;
            if (!res.write(chunk)) return res.once('drain', pump);
          }
          if (!res.destroyed) res.end();
          return undefined;
        })();
      };
      const result = await openRequest(`/iiif-images/${ids.iiif}/1`, { cookie: cookies.admin }).done;
      expect(result.status).toBe(200);
      expect(result.complete).toBe(false);
      expect(result.bytes).toBeGreaterThan(0);
      expect(result.bytes).toBeLessThanOrEqual(settings.maxBytes);
      await waitFor(() => proxyModule().slotPool.inUse() === 0);
    }, 30_000);

    it('cuts the response when the upstream stalls mid-body, and releases the slot', async () => {
      proxyModule().settings.timeoutMs = 200;
      stubHandler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        res.write(Buffer.alloc(1000, 1));
      };
      const result = await openRequest(`/iiif-images/${ids.iiif}/1`, { cookie: cookies.admin }).done;
      expect(result.status).toBe(200);
      expect(result.complete).toBe(false);
      expect(result.bytes).toBe(1000);
      await waitFor(() => proxyModule().slotPool.inUse() === 0);
    });

    it('releases the slot after an upstream failure mid-body', async () => {
      stubHandler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        res.write(Buffer.alloc(1000, 1));
        setTimeout(() => res.destroy(), 20);
      };
      const result = await openRequest(`/iiif-images/${ids.iiif}/1`, { cookie: cookies.admin }).done;
      expect(result.status).toBe(200);
      expect(result.complete).toBe(false);
      await waitFor(() => proxyModule().slotPool.inUse() === 0);
    });
  });

  // ── FR1.6: methods and ranges ────────────────────────────────────────────
  describe('methods and ranges', () => {
    it('answers HEAD with the GET status and headers, no body, after an upstream HEAD', async () => {
      const res = await request(appServer).head(`/iiif-images/${ids.iiif}/1`).set('Cookie', cookies.admin);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/jpeg');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cache-control']).toBe('private, max-age=86400');
      expect(stubRequests).toHaveLength(1);
      expect(stubRequests[0].method).toBe('HEAD');
      await waitFor(() => proxyModule().slotPool.inUse() === 0);
    });

    it('runs the access and page checks for HEAD with no upstream request', async () => {
      const anon = await request(appServer).head(`/iiif-images/${ids.iiif}/1`);
      expect(anon.status).toBe(302);
      const bad = await request(appServer).head(`/iiif-images/${ids.iiif}/0`).set('Cookie', cookies.admin);
      expect(bad.status).toBe(404);
      expect(stubRequests).toHaveLength(0);
    });

    it('answers other methods with 405', async () => {
      const res = await request(appServer).options(`/iiif-images/${ids.iiif}/1`).set('Cookie', cookies.admin);
      expect(res.status).toBe(405);
      expect(stubRequests).toHaveLength(0);
    });

    it('does not forward Range and answers the full image with 200', async () => {
      const res = await get(`/iiif-images/${ids.iiif}/1`, cookies.admin).set('Range', 'bytes=0-3');
      expect(res.status).toBe(200);
      expect(Number(res.headers['content-length'])).toBe(JPEG.length);
      expect(stubRequests[0].headers.range).toBeUndefined();
    });
  });

  // ── Review R-02: compressed upstream bodies (FR1.1, FR1.4) ───────────────
  // Node's fetch decodes a gzip body on its own, so a compressed upstream
  // Content-Length no longer describes the bytes the viewer receives.
  describe('compressed upstream bodies (review R-02)', () => {
    it('asks the upstream for an unencoded body', async () => {
      const res = await get(`/iiif-images/${ids.iiif}/1`, cookies.admin);
      expect(res.status).toBe(200);
      expect(stubRequests).toHaveLength(1);
      expect(stubRequests[0].headers['accept-encoding']).toBe('identity');
    });

    it('sends no mismatched Content-Length for a gzip upstream, and the whole decoded body', async () => {
      const image = Buffer.concat([JPEG, Buffer.alloc(8000, 0x41)]);
      const gzipped = zlib.gzipSync(image);
      expect(gzipped.length).toBeLessThan(image.length);
      stubHandler = (req, res) => {
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Encoding': 'gzip',
          'Content-Length': String(gzipped.length)
        });
        res.end(gzipped);
      };
      const result = await openRequest(`/iiif-images/${ids.iiif}/1`, { cookie: cookies.admin }).done;
      expect(result.error && result.error.message).toBeUndefined();
      expect(result.status).toBe(200);
      expect(stubRequests[0].headers['accept-encoding']).toBe('identity');
      expect(result.headers['content-encoding']).toBeUndefined();
      if (result.headers['content-length'] !== undefined) {
        expect(result.headers['content-length']).toBe(String(image.length));
      }
      expect(result.complete).toBe(true);
      expect(result.bytes).toBe(image.length);
      await waitFor(() => proxyModule().slotPool.inUse() === 0);
    });
  });

  // ── Review R-01: anonymous HEAD and the image rate limit (NFR1) ──────────
  // The anonymous image limiter in server.js is skipped outside production,
  // and no existing test runs the app's limiters in production mode, so these
  // tests exercise the exported matcher directly (plan Step 13 fallback). The
  // second test puts that matcher behind the app's own limiter factory with a
  // lowered threshold, to show GET and HEAD spend one budget.
  describe('anonymous image rate limit (review R-01)', () => {
    function serverModule() {
      return require('../../server');
    }

    it.each([
      ['GET', '/uploads/a.jpg', true],
      ['HEAD', '/uploads/a.jpg', true],
      ['GET', '/iiif-images/1/1', true],
      ['HEAD', '/iiif-images/1/1', true],
      ['POST', '/uploads/a.jpg', false],
      ['POST', '/iiif-images/1/1', false],
      ['GET', '/documents/1', false],
      ['HEAD', '/collections', false]
    ])('%s %s counts against the image budget: %p', (method, path, expected) => {
      expect(serverModule().isUploadProxyPath({ method, path })).toBe(expected);
    });

    it('refuses an anonymous HEAD to either prefix once GET and HEAD have spent the budget', async () => {
      const { isUploadProxyPath } = serverModule();
      const { createLimiter } = require('../../utils/rate-limit-store');
      const limited = express();
      limited.use(createLimiter({
        prefix: 'test-anon-uploads',
        windowMs: 60 * 1000,
        max: 3,
        standardHeaders: true,
        legacyHeaders: false,
        skip: (req) => !isUploadProxyPath(req)
      }));
      limited.all(/.*/, (req, res) => res.status(200).end());

      expect((await request(limited).get('/uploads/a.jpg')).status).toBe(200);
      expect((await request(limited).head('/iiif-images/1/1')).status).toBe(200);
      expect((await request(limited).head('/uploads/a.jpg')).status).toBe(200);
      expect((await request(limited).head('/iiif-images/1/1')).status).toBe(429);
      expect((await request(limited).head('/uploads/a.jpg')).status).toBe(429);
      expect((await request(limited).get('/iiif-images/1/1')).status).toBe(429);
    });
  });

  // ── NFR1: the per-process cap of 8 and slot release ──────────────────────
  describe('concurrency cap', () => {
    it('holds the ninth request until a viewer aborts, then lets it through, leaving no slot held', async () => {
      const { slotPool, settings } = proxyModule();
      expect(settings.maxConcurrent).toBe(8);
      stubHandler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        res.write(Buffer.alloc(100, 1)); // hold the response open
      };

      const clients = [];
      for (let i = 0; i < 9; i += 1) {
        clients.push(openRequest(`/iiif-images/${ids.iiif}/1`, { cookie: cookies.admin }));
      }
      await waitFor(() => stubRequests.length === 8);
      await waitFor(() => slotPool.waiting() === 1);
      await delay(150);
      expect(stubRequests).toHaveLength(8);
      expect(slotPool.inUse()).toBe(8);

      // A viewer aborts one held response mid-stream; the waiting request
      // takes its slot.
      clients[0].req.destroy();
      await waitFor(() => stubRequests.length === 9);

      for (const client of clients) client.req.destroy();
      await Promise.all(clients.map((c) => c.done));
      await waitFor(() => slotPool.inUse() === 0 && slotPool.waiting() === 0);
    }, 20_000);
  });
});
