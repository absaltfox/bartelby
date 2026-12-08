'use strict';

// The one definition of "background request" (FR7; #122, #123). The CSRF check,
// the auth guards and the error handler all decide between a JSON answer and an
// HTML page/redirect, and they used to decide differently (`server.js` tested
// `includes('/api/')`, `middleware/csrf.js` tested `startsWith('/api/')`), so a
// page script's fetch to `/documents/:id/metadata` got an HTML redirect it read
// as success. Per docs/development-principles.md "Guards must be symmetric",
// they now share this predicate; see docs/ui-template-standards.md "CSRF".
//
// A request is background when any of these hold:
//   - it carries an `X-CSRF-Token` header — only page scripts send that header,
//     forms send the token as the `_csrf` body field;
//   - its Accept header prefers JSON over HTML — `*/*` and a browser
//     navigation's `text/html,...` both resolve to html, so they stay pages;
//   - its path starts with `/api/` — external API clients that send neither
//     header still get JSON.

function isBackgroundRequest(req) {
  if (!req) return false;

  const token = typeof req.get === 'function'
    ? req.get('X-CSRF-Token')
    : req.headers && req.headers['x-csrf-token'];
  if (token) return true;

  if (typeof req.accepts === 'function' && req.accepts(['html', 'json']) === 'json') {
    return true;
  }

  return typeof req.path === 'string' && req.path.startsWith('/api/');
}

module.exports = { isBackgroundRequest };
