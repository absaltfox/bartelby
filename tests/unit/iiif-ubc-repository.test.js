'use strict';

// UBC repository move (intent 261221-ubc-dams-migration; R-01, FR1.1, FR1.3,
// FR5.2). Whether a repository "answers" for an item, gives a definitive miss,
// or failed transiently is decided by HTTP status, never by message text: the
// IIIF client's error messages embed the manifest URL, so an item id whose
// dashed form contains "503" used to turn a permanent 500 into an endless
// requeue (utils/worker-runtime.js isTransientError substring match).

function statusError(status) {
  const err = new Error(`IIIF_JSON_FETCH_FAILED: ${status} fetching https://iiif.test/presentation/x/manifest`);
  err.status = status;
  err.transient = [408, 429, 502, 503, 504, 529].includes(status);
  return err;
}

function manifestWithCanvases(n) {
  return {
    '@context': 'http://iiif.io/api/presentation/2/context.json',
    '@id': 'https://iiif.test/presentation/dams.royalfisk.1-0040134.0000/manifest',
    label: 'A letter',
    sequences: [{
      canvases: Array.from({ length: n }, (_, i) => ({
        '@id': `https://iiif.test/canvas/${i}`,
        images: [{ resource: { '@id': `https://iiif.test/img/${i}.jpg` } }]
      }))
    }]
  };
}

describe('classifyManifestResult (status table, R-01)', () => {
  const { classifyManifestResult } = require('../../utils/iiif/sources/ubc-oc');

  test('a 200 that parses with at least one canvas answers', () => {
    expect(classifyManifestResult({ doc: manifestWithCanvases(3) })).toBe('answers');
  });

  test('a 200 with zero canvases is a definitive miss', () => {
    expect(classifyManifestResult({ doc: manifestWithCanvases(0) })).toBe('miss');
  });

  test('a 200 whose body is not a manifest is a definitive miss', () => {
    expect(classifyManifestResult({ doc: 'not json at all' })).toBe('miss');
    expect(classifyManifestResult({ doc: null })).toBe('miss');
  });

  test.each([404, 410, 500, 400, 403, 501])('HTTP %i is a definitive miss', (status) => {
    expect(classifyManifestResult({ error: statusError(status) })).toBe('miss');
  });

  test.each([408, 429, 502, 503, 504, 529])('HTTP %i is transient', (status) => {
    expect(classifyManifestResult({ error: statusError(status) })).toBe('transient');
  });

  test('a network error or timeout (no status) is transient', () => {
    const err = new Error('IIIF_JSON_FETCH_FAILED: ETIMEDOUT: request timed out');
    err.status = null;
    err.transient = true;
    expect(classifyManifestResult({ error: err })).toBe('transient');
  });

  test('a 500 for an item id whose dashed form contains 503 is a miss, not transient', () => {
    const err = new Error('IIIF_JSON_FETCH_FAILED: 500 fetching https://iiif.test/presentation/cdm.royalfisk.1-0503111.0000/manifest');
    err.status = 500;
    err.transient = false;
    expect(classifyManifestResult({ error: err })).toBe('miss');
  });
});

describe('isTransientError honours an explicit transient flag (R-01)', () => {
  const { isTransientError } = require('../../utils/worker-runtime');

  test('err.transient = false wins over a "503" in the message', () => {
    const err = new Error('IIIF_JSON_FETCH_FAILED: 500 fetching .../cdm.royalfisk.1-0503111.0000/manifest');
    err.transient = false;
    expect(isTransientError(err)).toBe(false);
  });

  test('err.transient = true wins over a message with no transient token', () => {
    const err = new Error('IIIF_JSON_FETCH_FAILED: 502 fetching x');
    err.transient = true;
    expect(isTransientError(err)).toBe(true);
  });

  test('without the flag, the existing substring check still applies', () => {
    expect(isTransientError(new Error('upstream 503'))).toBe(true);
    expect(isTransientError(new Error('IIIF_JSON_FETCH_FAILED: 500 fetching x'))).toBe(false);
  });
});

describe('fetchIiifJson attaches status and transient to its errors (R-01)', () => {
  function loadClient(fetchImpl) {
    let client;
    jest.isolateModules(() => {
      jest.doMock('../../utils/http-client', () => ({ fetchWithTimeout: jest.fn(fetchImpl) }));
      client = require('../../utils/iiif/client');
    });
    return client;
  }

  afterEach(() => {
    jest.dontMock('../../utils/http-client');
  });

  test('a 500 carries status 500 and transient false', async () => {
    const { fetchIiifJson } = loadClient(async () => ({ ok: false, status: 500 }));
    await expect(fetchIiifJson('https://iiif.test/presentation/cdm.r.1-0503111.0000/manifest'))
      .rejects.toMatchObject({ status: 500, transient: false });
  });

  test('a 503 carries status 503 and transient true', async () => {
    const { fetchIiifJson } = loadClient(async () => ({ ok: false, status: 503 }));
    await expect(fetchIiifJson('https://iiif.test/m')).rejects.toMatchObject({ status: 503, transient: true });
  });

  test('a network error carries status null and transient true', async () => {
    const { fetchIiifJson } = loadClient(async () => { throw new Error('fetch failed'); });
    await expect(fetchIiifJson('https://iiif.test/m')).rejects.toMatchObject({ status: null, transient: true });
  });

  test('a 200 whose body does not parse carries status 200 and transient false', async () => {
    const { fetchIiifJson } = loadClient(async () => ({
      ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); }
    }));
    await expect(fetchIiifJson('https://iiif.test/m')).rejects.toMatchObject({ status: 200, transient: false });
  });
});
