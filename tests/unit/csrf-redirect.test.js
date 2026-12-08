'use strict';

const accepts = require('accepts');

// Load csrf middleware in isolation — no app boot needed.
const { validateCsrf } = require('../../middleware/csrf');

const SESSION_NOTICE = 'Your session expired. Please try again.';

function makeReq({ method, body, session, headers = {}, path = '/settings' }) {
  const req = {
    method,
    body: body || {},
    session: session || { csrfToken: 'valid-token-abc' },
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    path,
    get: (name) => headers[name.toLowerCase()] || null
  };
  req.accepts = (types) => accepts(req).types(types);
  return req;
}

function makeRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.redirect = jest.fn().mockReturnValue(res);
  return res;
}

describe('validateCsrf', () => {
  it('redirects to "/" on invalid token, ignoring Referer, with a one-time session notice', () => {
    const req = makeReq({
      method: 'POST',
      body: { _csrf: 'wrong-token' },
      headers: { referer: 'http://evil.example.com/phish' }
    });
    const res = makeRes();
    const next = jest.fn();

    validateCsrf(req, res, next);

    expect(res.redirect).toHaveBeenCalledWith('/');
    expect(next).not.toHaveBeenCalled();
    // #122 (FR2): the notice must reach the landing page, so it is stored in
    // the session key the header renders, not in `authError`, which only the
    // login page reads.
    expect(req.session.sessionNotice).toBe(SESSION_NOTICE);
    expect(req.session.authError).toBeUndefined();
  });

  it('does not redirect to Referer even when Referer is a same-origin path', () => {
    const req = makeReq({
      method: 'POST',
      body: { _csrf: 'bad' },
      headers: { referer: '/settings' }
    });
    const res = makeRes();
    validateCsrf(req, res, jest.fn());

    // Redirect target must be exactly '/'
    expect(res.redirect).toHaveBeenCalledWith('/');
  });

  it('answers a background request carrying X-CSRF-Token with 403 JSON, not a redirect', () => {
    const req = makeReq({
      method: 'POST',
      path: '/admin/api/x',
      headers: { 'x-csrf-token': 'bad-token' }
    });
    const res = makeRes();
    const next = jest.fn();

    validateCsrf(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'csrf_invalid' }));
    expect(res.redirect).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('answers an Accept: application/json request on a non-/api/ path with 403 JSON', () => {
    const req = makeReq({
      method: 'POST',
      path: '/documents/1/metadata',
      body: { _csrf: 'bad-token' },
      headers: { accept: 'application/json' }
    });
    const res = makeRes();

    validateCsrf(req, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'csrf_invalid' }));
    expect(res.redirect).not.toHaveBeenCalled();
  });
});
