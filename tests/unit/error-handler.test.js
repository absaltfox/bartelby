'use strict';

// FR6 (review FR13, XHR part): the Express error handler chose JSON only when
// the URL contained `/api/`, so a page script's fetch to e.g.
// `/documents/:id/metadata` that threw got the HTML error page, which the
// script could not read. It now uses the shared background-request predicate
// (utils/request-kind.js; docs/ui-template-standards.md "CSRF").

const accepts = require('accepts');

jest.mock('../../utils/logger', () => ({
  error: jest.fn(() => Promise.resolve())
}));

const logger = require('../../utils/logger');
const { errorHandler } = require('../../middleware/error-handler');

const BROWSER_NAV_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

function makeReq({ headers = {}, originalUrl = '/documents/1/metadata', method = 'POST' } = {}) {
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  const req = {
    method,
    headers: lower,
    originalUrl,
    path: originalUrl.split('?')[0],
    get: (name) => lower[name.toLowerCase()],
    user: null
  };
  req.accepts = (types) => accepts(req).types(types);
  return req;
}

function makeRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.render = jest.fn().mockReturnValue(res);
  return res;
}

describe('errorHandler', () => {
  beforeEach(() => {
    logger.error.mockClear();
  });

  it('answers a background request that threw a 500 with JSON, hiding the internal message', () => {
    const req = makeReq({ headers: { 'X-CSRF-Token': 't', Accept: 'application/json' } });
    const res = makeRes();

    errorHandler(new Error('database exploded'), req, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'Something went wrong!' });
    expect(res.render).not.toHaveBeenCalled();
  });

  it('keeps the error status code for a background request', () => {
    const req = makeReq({ headers: { Accept: 'application/json' }, method: 'GET' });
    const res = makeRes();
    const err = Object.assign(new Error('Not here.'), { status: 404 });

    errorHandler(err, req, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Not here.' });
  });

  it('renders the HTML error page for a page request', () => {
    const req = makeReq({ headers: { Accept: BROWSER_NAV_ACCEPT }, method: 'GET', originalUrl: '/documents/1' });
    const res = makeRes();

    errorHandler(new Error('boom'), req, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.render).toHaveBeenCalledWith('error', expect.objectContaining({ message: 'Something went wrong!' }));
    expect(res.json).not.toHaveBeenCalled();
  });

  it('logs each error exactly once', () => {
    errorHandler(new Error('one'), makeReq({ headers: { Accept: 'application/json' } }), makeRes(), jest.fn());
    errorHandler(new Error('two'), makeReq({ headers: { Accept: BROWSER_NAV_ACCEPT } }), makeRes(), jest.fn());

    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledWith('http', 'Unhandled Express error.', expect.objectContaining({ statusCode: 500 }));
  });
});
