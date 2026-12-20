'use strict';

/**
 * Unit tests for middleware/collection-scope.js (#125, NFR1): the manage
 * routes' item-in-collection guard. Out of scope, missing and malformed ids
 * all get the same not-found answer (docs/development-principles.md "Access
 * predicates fail closed"); a bulk request is refused whole before any write.
 */

jest.mock('../../database/db', () => ({ collectionScopeAsync: {} }));

const { createCollectionScopeMiddleware, BULK_CAP } = require('../../middleware/collection-scope');

function makeReq({ params = {}, body = {}, background = false } = {}) {
  return {
    params: { collectionId: '7', ...params },
    body,
    path: '/x',
    get(name) {
      if (background && name.toLowerCase() === 'x-csrf-token') return 'token';
      return undefined;
    },
    accepts() { return background ? 'json' : 'html'; }
  };
}

function makeRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  res.render = jest.fn(() => res);
  return res;
}

// asyncHandler-wrapped middleware returns a promise from the inner handler;
// await a tick so assertions see its effects.
async function run(mw, req, res, next) {
  await mw(req, res, next);
  await new Promise((resolve) => setImmediate(resolve));
}

describe('requireInCollection', () => {
  let checks;
  let mw;

  beforeEach(() => {
    checks = { citationInCollection: jest.fn(async (id, cid) => id === 1 && cid === 7) };
    mw = createCollectionScopeMiddleware(checks);
  });

  it('calls next() for an item in the collection', async () => {
    const next = jest.fn();
    const res = makeRes();
    await run(mw.requireInCollection('citation', 'id'), makeReq({ params: { id: '1' } }), res, next);
    expect(next).toHaveBeenCalledWith();
    expect(checks.citationInCollection).toHaveBeenCalledWith(1, 7);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('answers a background request with 404 JSON when the item is out of scope', async () => {
    const next = jest.fn();
    const res = makeRes();
    await run(mw.requireInCollection('citation', 'id'), makeReq({ params: { id: '2' }, background: true }), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Not found.', code: 'not_found' });
  });

  it('answers a page request with the 404 page when the item is out of scope', async () => {
    const next = jest.fn();
    const res = makeRes();
    await run(mw.requireInCollection('citation', 'id'), makeReq({ params: { id: '2' } }), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.render).toHaveBeenCalledWith('error', expect.objectContaining({ message: 'Page not found' }));
  });

  it('answers a malformed id with the same 404 and runs no check', async () => {
    for (const id of ['abc', '0', '-1', '1.5', '5abc']) {
      const next = jest.fn();
      const res = makeRes();
      await run(mw.requireInCollection('citation', 'id'), makeReq({ params: { id }, background: true }), res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Not found.', code: 'not_found' });
    }
    expect(checks.citationInCollection).not.toHaveBeenCalled();
  });

  it('answers a non-integer collection id with 404', async () => {
    const next = jest.fn();
    const res = makeRes();
    await run(mw.requireInCollection('citation', 'id'), makeReq({ params: { id: '1', collectionId: 'x' }, background: true }), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(checks.citationInCollection).not.toHaveBeenCalled();
  });

  it('throws at definition time for an unknown kind', () => {
    expect(() => mw.requireInCollection('nope', 'id')).toThrow(/unknown kind/);
  });
});

describe('requireAllInCollection', () => {
  let checks;
  let mw;

  beforeEach(() => {
    checks = { citationInCollection: jest.fn(async (id) => id !== 99) };
    mw = createCollectionScopeMiddleware(checks);
  });

  it('calls next() when every id is in the collection and records the ids', async () => {
    const next = jest.fn();
    const req = makeReq({ body: { ids: [1, '2', 3] }, background: true });
    await run(mw.requireAllInCollection('citation', 'ids'), req, makeRes(), next);
    expect(next).toHaveBeenCalledWith();
    expect(req.collectionScopedIds).toEqual([1, 2, 3]);
  });

  it('answers 404 and does not call next() when one id is out of scope', async () => {
    const next = jest.fn();
    const res = makeRes();
    await run(mw.requireAllInCollection('citation', 'ids'), makeReq({ body: { ids: [1, 99, 3] }, background: true }), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Not found.', code: 'not_found' });
  });

  it('answers 400 for an empty or missing list', async () => {
    for (const body of [{ ids: [] }, {}, { ids: ['abc', null] }]) {
      const next = jest.fn();
      const res = makeRes();
      await run(mw.requireAllInCollection('citation', 'ids'), makeReq({ body, background: true }), res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(400);
    }
    expect(checks.citationInCollection).not.toHaveBeenCalled();
  });

  it('answers 400 for more than the cap before any check runs', async () => {
    const ids = Array.from({ length: BULK_CAP + 1 }, (_, i) => i + 1);
    const next = jest.fn();
    const res = makeRes();
    await run(mw.requireAllInCollection('citation', 'ids'), makeReq({ body: { ids }, background: true }), res, next);
    expect(BULK_CAP).toBe(200);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(checks.citationInCollection).not.toHaveBeenCalled();
  });
});
