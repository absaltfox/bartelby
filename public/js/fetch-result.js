// Shared reading of a page script's save response (#123, FR5; review R-03).
//
// `res.ok` alone is not "saved": when the session has expired, the server used
// to answer with a redirect to /login, fetch() followed it silently, and the
// 200 HTML sign-in page looked like success. Page scripts call
// `BartelbyFetchResult.classify(response, bodyJson)` instead, which also reads
// the JSON error codes the server sends (`csrf_invalid`, `auth_required`; see
// docs/ui-template-standards.md "CSRF" and "Feedback States").
//
// Loaded in the shared head (views/partials/header.ejs) ahead of page scripts,
// per the Page Shell order in docs/ui-template-standards.md. Also exported via
// module.exports when `module` exists, so Jest can load it without a DOM.
(function(root) {
  'use strict';

  var MESSAGES = {
    sessionExpired: 'Your session expired — copy your changes, then reload and sign in.',
    noPermission: 'You don\'t have permission to do that.',
    failed: 'Could not save. Try again.'
  };

  function contentTypeOf(response) {
    var headers = response && response.headers;
    if (!headers || typeof headers.get !== 'function') return '';
    return String(headers.get('content-type') || '').toLowerCase();
  }

  function fail(message) {
    return { ok: false, message: message };
  }

  /**
   * Classifies a fetch() Response (plus its parsed JSON body, or null).
   * Returns { ok: true, message: '' } only for an OK, not-redirected, non-HTML
   * response; otherwise { ok: false, message } with the likely cause.
   */
  function classify(response, bodyJson) {
    if (!response) return fail(MESSAGES.failed);
    // A followed redirect means a guard sent the request to a page (/login).
    if (response.redirected) return fail(MESSAGES.sessionExpired);
    if (response.status === 401) return fail(MESSAGES.sessionExpired);
    if (response.status === 403) {
      var code = bodyJson && bodyJson.code;
      return fail(code === 'csrf_invalid' ? MESSAGES.sessionExpired : MESSAGES.noPermission);
    }
    if (!response.ok) return fail(MESSAGES.failed);
    // An HTML page where data was expected is the sign-in page, not a save.
    if (contentTypeOf(response).indexOf('text/html') !== -1) return fail(MESSAGES.sessionExpired);
    return { ok: true, message: '' };
  }

  /** Resolves to the response's JSON body, or null when it has none. */
  function readJson(response) {
    if (!response || contentTypeOf(response).indexOf('json') === -1) {
      return Promise.resolve(null);
    }
    return response.clone().json().catch(function() { return null; });
  }

  /** The response's lower-cased Content-Type header ('' when absent). */
  function contentType(response) {
    return contentTypeOf(response);
  }

  var api = {
    MESSAGES: MESSAGES,
    classify: classify,
    readJson: readJson,
    contentType: contentType
  };

  root.BartelbyFetchResult = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
