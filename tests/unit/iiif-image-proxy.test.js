'use strict';

// Pure helpers of the IIIF image proxy (#72; intent 261220-iiif-images-panel,
// requirements FR1.3, FR1.5, FR1.7 and NFR1 review R-08). The streaming core
// and the route are covered end to end in
// tests/integration/iiif-image-proxy.test.js.

function loadProxy(imageBase) {
  let mod;
  const previous = process.env.UBC_OC_IMAGE_BASE;
  if (imageBase === undefined) delete process.env.UBC_OC_IMAGE_BASE;
  else process.env.UBC_OC_IMAGE_BASE = imageBase;
  jest.isolateModules(() => {
    mod = require('../../utils/iiif-image-proxy');
  });
  if (previous === undefined) delete process.env.UBC_OC_IMAGE_BASE;
  else process.env.UBC_OC_IMAGE_BASE = previous;
  return mod;
}

const STORED = 'https://iiif.library.ubc.ca/image/cdm.test.1-0000001.0000/full/2000,/0/default.jpg';

describe('iiif-image-proxy: origin check (FR1.3)', () => {
  const proxy = loadProxy(undefined);

  test('parses the configured image origin with an explicit default port', () => {
    expect(proxy.getIiifImageOrigin()).toEqual({
      protocol: 'https:',
      hostname: 'iiif.library.ubc.ca',
      port: '443'
    });
  });

  test('accepts a URL on the configured origin, host compared case-insensitively', () => {
    expect(proxy.isIiifImageUrl(STORED)).toBe(true);
    expect(proxy.isIiifImageUrl('https://IIIF.Library.UBC.ca/image/x/full/2000,/0/default.jpg')).toBe(true);
    expect(proxy.isIiifImageUrl('https://iiif.library.ubc.ca:443/image/x/full/2000,/0/default.jpg')).toBe(true);
  });

  test.each([
    ['a look-alike suffix host', 'https://iiif.library.ubc.ca.evil.test/image/x/full/2000,/0/default.jpg'],
    ['userinfo naming the real host', 'https://iiif.library.ubc.ca@evil.test/image/x/full/2000,/0/default.jpg'],
    ['the http scheme', 'http://iiif.library.ubc.ca/image/x/full/2000,/0/default.jpg'],
    ['a different port', 'https://iiif.library.ubc.ca:8443/image/x/full/2000,/0/default.jpg']
  ])('refuses %s', (_label, value) => {
    expect(proxy.isIiifImageUrl(value)).toBe(false);
  });

  test.each([
    ['any userinfo', 'https://user:pw@iiif.library.ubc.ca/image/x/full/2000,/0/default.jpg'],
    ['an /uploads path', '/uploads/page_abc123.jpg'],
    ['an unparseable value', 'not a url'],
    ['an empty value', ''],
    ['a non-string', null],
    ['another host', 'https://example.test/image/x/full/2000,/0/default.jpg']
  ])('refuses %s', (_label, value) => {
    expect(proxy.isIiifImageUrl(value)).toBe(false);
  });

  test('follows UBC_OC_IMAGE_BASE and then refuses the default origin (FR4.2)', () => {
    const custom = loadProxy('http://127.0.0.1:45678');
    expect(custom.getIiifImageOrigin()).toEqual({ protocol: 'http:', hostname: '127.0.0.1', port: '45678' });
    expect(custom.isIiifImageUrl('http://127.0.0.1:45678/image/x/full/2000,/0/default.jpg')).toBe(true);
    expect(custom.isIiifImageUrl(STORED)).toBe(false);
  });
});

describe('iiif-image-proxy: page parameter and page lookup (FR1.7)', () => {
  const proxy = loadProxy(undefined);

  test('accepts positive integers only', () => {
    expect(proxy.parsePageParam('1')).toBe(1);
    expect(proxy.parsePageParam('12')).toBe(12);
  });

  test.each(['0', '-1', 'abc', '1.5', '', '1e2', ' 1', undefined])('refuses %p', (raw) => {
    expect(proxy.parsePageParam(raw)).toBeNull();
  });

  const doc = {
    id: 4,
    image_path: STORED,
    metadata: JSON.stringify({ additional_pages: [STORED.replace('.0000/', '.0001/'), ''] })
  };

  test('page 1 is image_path and later pages come from metadata.additional_pages', () => {
    expect(proxy.getPageImage(doc, 1)).toBe(STORED);
    expect(proxy.getPageImage(doc, 2)).toBe(STORED.replace('.0000/', '.0001/'));
    expect(proxy.getPageImage({ ...doc, metadata: { additional_pages: ['x'] } }, 2)).toBe('x');
  });

  test('an empty stored value and a page past the last page are null', () => {
    expect(proxy.getPageImage(doc, 3)).toBeNull();
    expect(proxy.getPageImage(doc, 4)).toBeNull();
    expect(proxy.getPageImage({ id: 5, image_path: null, metadata: '{}' }, 1)).toBeNull();
    expect(proxy.getPageImage({ id: 5, image_path: STORED, metadata: 'not json' }, 2)).toBeNull();
  });
});

describe('iiif-image-proxy: thumb size rewrite and proxy URLs (FR1.5, FR2)', () => {
  const proxy = loadProxy(undefined);
  const base = 'https://iiif.library.ubc.ca/image/cdm.test.1-0000001.0000';

  test.each(['2000,', 'max', 'full', '1200,1600', 'pct:50'])('thumb replaces the size segment %p with 400,', (size) => {
    expect(proxy.rewriteSize(`${base}/full/${size}/0/default.jpg`, 'thumb'))
      .toBe(`${base}/full/400,/0/default.jpg`);
  });

  test('full, or a URL not in Image API form, is returned unchanged', () => {
    expect(proxy.rewriteSize(STORED, 'full')).toBe(STORED);
    const odd = 'https://iiif.library.ubc.ca/image/cdm.test/info.json';
    expect(proxy.rewriteSize(odd, 'thumb')).toBe(odd);
    expect(proxy.rewriteSize('not a url', 'thumb')).toBe('not a url');
  });

  test('proxyUrlFor builds the Bartelby URL, never carrying the upstream URL', () => {
    expect(proxy.proxyUrlFor(9, 1, 'full')).toBe('/iiif-images/9/1');
    expect(proxy.proxyUrlFor(9, 3)).toBe('/iiif-images/9/3');
    expect(proxy.proxyUrlFor(9, 1, 'thumb')).toBe('/iiif-images/9/1?size=thumb');
  });
});

describe('iiif-image-proxy: slot pool (NFR1, R-08)', () => {
  const proxy = loadProxy(undefined);

  test('the shipped limits are 15 s, 25 MB and 8 slots', () => {
    expect(proxy.settings.timeoutMs).toBe(15000);
    expect(proxy.settings.slotWaitMs).toBe(15000);
    expect(proxy.settings.maxConcurrent).toBe(8);
    expect(proxy.settings.maxBytes).toBe(25 * 1024 * 1024);
  });

  test('hands out slots up to the cap and releases each exactly once', async () => {
    const pool = proxy.createSlotPool({ maxConcurrent: 2, slotWaitMs: 1000 });
    const a = await pool.acquire();
    const b = await pool.acquire();
    expect(pool.inUse()).toBe(2);
    a();
    a(); // a second release has no effect
    expect(pool.inUse()).toBe(1);
    b();
    expect(pool.inUse()).toBe(0);
  });

  test('a waiting request gets the slot that is released', async () => {
    const pool = proxy.createSlotPool({ maxConcurrent: 1, slotWaitMs: 1000 });
    const first = await pool.acquire();
    const waiting = pool.acquire();
    expect(pool.waiting()).toBe(1);
    first();
    const second = await waiting;
    expect(typeof second).toBe('function');
    expect(pool.inUse()).toBe(1);
    second();
    second();
    expect(pool.inUse()).toBe(0);
  });

  test('a request that waits past the limit gets null (503) and holds no slot', async () => {
    const pool = proxy.createSlotPool({ maxConcurrent: 1, slotWaitMs: 20 });
    const first = await pool.acquire();
    const timedOut = await pool.acquire();
    expect(timedOut).toBeNull();
    expect(pool.waiting()).toBe(0);
    first();
    expect(pool.inUse()).toBe(0);
  });
});
