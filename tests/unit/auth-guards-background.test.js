'use strict';

// Regression for #123 (FR4, review R-02): the sign-in and role guards answered
// every request with a page redirect or an HTML error page, and stored
// `returnTo` for any URL. A page script's save that hit an expired session got
// a 302 to /login, fetch() followed it, and the script reported "Saved."; a
// background poll overwrote `returnTo`, so signing in landed the user on raw
// JSON. Per docs/development-principles.md "Guards must be symmetric", every
// guard now answers background requests (utils/request-kind.js) with JSON and
// remembers only page GETs.

const accepts = require('accepts');

jest.mock('../../database/db', () => ({
  usersAsync: { findByUsername: jest.fn(), findById: jest.fn() },
  userCollectionAccessAsync: {
    getRoleForUser: jest.fn(async () => null),
    hasRoleOnDocumentCollections: jest.fn(async () => false),
    getManagerCollectionIds: jest.fn(async () => [])
  },
  roleAtLeast: jest.fn(() => false)
}));

const {
  requireAuth,
  requireAdmin,
  requireCollectionRole,
  requireDocumentRole,
  requireAdminOrManager
} = require('../../middleware/auth');

const BROWSER_NAV_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const ACTIVE_USER = { id: 7, role: 'user', status: 'active', access_all: false };

function makeReq({
  method = 'GET',
  headers = {},
  originalUrl = '/documents/1/metadata',
  user = null,
  params = { id: '1' }
} = {}) {
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  const req = {
    method,
    headers: lower,
    originalUrl,
    path: originalUrl.split('?')[0],
    params,
    session: {},
    user,
    get: (name) => lower[name.toLowerCase()],
    isAuthenticated: () => !!user,
    logout: jest.fn((cb) => { req.user = null; cb(); })
  };
  req.accepts = (types) => accepts(req).types(types);
  return req;
}

function makeRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.render = jest.fn().mockReturnValue(res);
  res.redirect = jest.fn().mockReturnValue(res);
  return res;
}

// The role guards are asyncHandler-wrapped; let their promise chain settle.
async function run(mw, req, res) {
  const next = jest.fn();
  mw(req, res, next);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  return next;
}

const GUARDS = [
  ['requireAuth', requireAuth],
  ['requireAdmin', requireAdmin],
  ['requireCollectionRole', requireCollectionRole('editor')],
  ['requireDocumentRole', requireDocumentRole('editor')],
  ['requireAdminOrManager', requireAdminOrManager]
];

const background = (extra = {}) => makeReq({
  method: 'POST',
  headers: { 'X-CSRF-Token': 't', Accept: 'application/json' },
  ...extra
});

describe('auth guards on background requests (#123)', () => {
  it.each(GUARDS)('%s answers an unauthenticated background request with 401 JSON and leaves returnTo alone', async (_name, guard) => {
    const req = background();
    const res = makeRes();
    const next = await run(guard, req, res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'auth_required' }));
    expect(res.redirect).not.toHaveBeenCalled();
    expect(req.session.returnTo).toBeUndefined();
    expect(next).not.toHaveBeenCalled();
  });

  it.each(GUARDS)('%s redirects an unauthenticated page GET to /login and remembers it', async (_name, guard) => {
    const req = makeReq({ headers: { Accept: BROWSER_NAV_ACCEPT }, originalUrl: '/admin/jobs' });
    const res = makeRes();
    await run(guard, req, res);

    expect(res.redirect).toHaveBeenCalledWith('/login');
    expect(req.session.returnTo).toBe('/admin/jobs');
  });

  it.each(GUARDS)('%s redirects an unauthenticated form POST to /login without remembering it', async (_name, guard) => {
    const req = makeReq({
      method: 'POST',
      headers: { Accept: BROWSER_NAV_ACCEPT, 'Content-Type': 'application/x-www-form-urlencoded' },
      originalUrl: '/documents/1/metadata'
    });
    const res = makeRes();
    await run(guard, req, res);

    expect(res.redirect).toHaveBeenCalledWith('/login');
    expect(req.session.returnTo).toBeUndefined();
  });

  it('requireAuth answers a pending user\'s background request with 403 JSON instead of /pending', async () => {
    const req = background({ user: { ...ACTIVE_USER, status: 'pending' } });
    const res = makeRes();
    await run(requireAuth, req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Account pending approval.' }));
    expect(res.redirect).not.toHaveBeenCalled();
  });

  it.each([
    ['requireAdmin', requireAdmin],
    ['requireCollectionRole', requireCollectionRole('editor')],
    ['requireDocumentRole', requireDocumentRole('editor')],
    ['requireAdminOrManager', requireAdminOrManager]
  ])('%s answers a role-denied background request with 403 JSON', async (_name, guard) => {
    const req = background({ user: ACTIVE_USER });
    const res = makeRes();
    const next = await run(guard, req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'forbidden' }));
    expect(res.render).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it.each([
    ['requireCollectionRole', requireCollectionRole('editor')],
    ['requireDocumentRole', requireDocumentRole('editor')]
  ])('%s answers an invalid id on a background request with 400 JSON', async (_name, guard) => {
    const req = background({ user: ACTIVE_USER, params: { id: 'abc' } });
    const res = makeRes();
    await run(guard, req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(String) }));
    expect(res.render).not.toHaveBeenCalled();
  });

  it.each([
    ['requireAdmin', requireAdmin, 403],
    ['requireCollectionRole', requireCollectionRole('editor'), 403],
    ['requireDocumentRole', requireDocumentRole('editor'), 403],
    ['requireAdminOrManager', requireAdminOrManager, 403]
  ])('%s keeps the HTML error page for a denied page request', async (_name, guard, status) => {
    const req = makeReq({ headers: { Accept: BROWSER_NAV_ACCEPT }, user: ACTIVE_USER });
    const res = makeRes();
    await run(guard, req, res);

    expect(res.status).toHaveBeenCalledWith(status);
    expect(res.render).toHaveBeenCalledWith('error', expect.objectContaining({ message: expect.any(String) }));
    expect(res.json).not.toHaveBeenCalled();
  });
});
