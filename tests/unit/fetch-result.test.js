'use strict';

// Regression for #123 (FR5, review R-03): page scripts treated any `res.ok` as
// saved. When the session had expired, fetch() followed the guard's redirect
// to /login, got a 200 HTML page, and the editor said "Saved." and reloaded,
// throwing away the user's text. public/js/fetch-result.js is the shared way
// page scripts read a save response (docs/ui-template-standards.md "Feedback
// States"). It is a browser IIFE that also exports through module.exports, so
// it loads here without jsdom.

const fetchResult = require('../../public/js/fetch-result');

const { classify, MESSAGES } = fetchResult;

function makeResponse({ status = 200, redirected = false, contentType = 'application/json; charset=utf-8' } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    redirected,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) }
  };
}

describe('BartelbyFetchResult.classify', () => {
  it('reports an OK, not redirected JSON response as ok', () => {
    expect(classify(makeResponse(), { ok: true })).toEqual({ ok: true, message: '' });
  });

  it('reports a redirected response as an expired session', () => {
    const result = classify(makeResponse({ redirected: true, contentType: 'text/html; charset=utf-8' }), null);
    expect(result.ok).toBe(false);
    expect(result.message).toBe(MESSAGES.sessionExpired);
  });

  it('reports a 401 as an expired session', () => {
    const result = classify(makeResponse({ status: 401 }), { error: 'Authentication required.', code: 'auth_required' });
    expect(result).toEqual({ ok: false, message: MESSAGES.sessionExpired });
  });

  it('reports a CSRF 403 as an expired session', () => {
    const result = classify(makeResponse({ status: 403 }), { error: 'Invalid or missing CSRF token.', code: 'csrf_invalid' });
    expect(result).toEqual({ ok: false, message: MESSAGES.sessionExpired });
  });

  it('reports any other 403 as missing permission', () => {
    const result = classify(makeResponse({ status: 403 }), { error: 'Nope.', code: 'forbidden' });
    expect(result).toEqual({ ok: false, message: MESSAGES.noPermission });
  });

  it('reports a 500 as a failed save', () => {
    const result = classify(makeResponse({ status: 500 }), { error: 'Something went wrong!' });
    expect(result).toEqual({ ok: false, message: 'Could not save. Try again.' });
  });

  it('reports an OK response with an HTML body as an expired session', () => {
    const result = classify(makeResponse({ contentType: 'text/html; charset=utf-8' }), null);
    expect(result).toEqual({ ok: false, message: MESSAGES.sessionExpired });
  });
});
