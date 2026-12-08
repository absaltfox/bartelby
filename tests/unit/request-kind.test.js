'use strict';

// FR7 (#122, #123): one shared definition of "background request" so the CSRF
// check, the auth guards and the error handler agree on who gets JSON.
const accepts = require('accepts');
const { isBackgroundRequest } = require('../../utils/request-kind');

const BROWSER_NAV_ACCEPT =
  'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';

function makeReq({ headers = {}, path = '/documents/1/metadata' } = {}) {
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  const req = {
    headers: lower,
    path,
    get: (name) => lower[name.toLowerCase()]
  };
  req.accepts = (types) => accepts(req).types(types);
  return req;
}

describe('isBackgroundRequest', () => {
  it('treats a request carrying an X-CSRF-Token header as background', () => {
    expect(isBackgroundRequest(makeReq({ headers: { 'X-CSRF-Token': 'abc' } }))).toBe(true);
  });

  it('treats Accept: application/json as background', () => {
    expect(isBackgroundRequest(makeReq({ headers: { Accept: 'application/json' } }))).toBe(true);
  });

  it('treats a browser navigation Accept header as a page request', () => {
    expect(isBackgroundRequest(makeReq({ headers: { Accept: BROWSER_NAV_ACCEPT } }))).toBe(false);
  });

  it('treats */* without a token header as a page request', () => {
    expect(isBackgroundRequest(makeReq({ headers: { Accept: '*/*' } }))).toBe(false);
  });

  it('treats a plain form post with neither header as a page request', () => {
    expect(isBackgroundRequest(makeReq({
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      path: '/settings'
    }))).toBe(false);
  });

  it('treats an /api/ path as background even with neither header', () => {
    expect(isBackgroundRequest(makeReq({ path: '/api/documents' }))).toBe(true);
  });
});
