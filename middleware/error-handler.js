'use strict';

const logger = require('../utils/logger');
const { isBackgroundRequest } = require('../utils/request-kind');

// The app's last-resort Express error handler, moved out of server.js so it can
// be tested in isolation (FR6). Behaviour is unchanged except for one thing:
// JSON vs the HTML error page is decided by the shared background-request
// predicate (utils/request-kind.js), not by the URL containing `/api/`, so a
// page script's fetch to any path gets an error body it can read
// (docs/ui-template-standards.md "CSRF"; docs/development-principles.md
// "Guards must be symmetric").
// The unused fourth parameter stays: Express identifies error handlers by arity.
function errorHandler(err, req, res, _next) {
  const statusCode = Number.isInteger(err?.statusCode)
    ? err.statusCode
    : Number.isInteger(err?.status)
      ? err.status
      : 500;
  const message = statusCode === 500
    ? 'Something went wrong!'
    : (err.message || 'Request failed.');
  void logger.error('http', 'Unhandled Express error.', {
    requestId: req.requestId || null,
    method: req.method,
    path: req.originalUrl,
    statusCode,
    contentType: req.headers['content-type'] || null,
    userId: req.user ? req.user.id : null,
    error: err.stack || err.message
  });
  if (isBackgroundRequest(req)) {
    return res.status(statusCode).json({
      error: message
    });
  }
  res.status(statusCode).render('error', {
    message,
    error: process.env.NODE_ENV === 'development' ? err : {}
  });
}

module.exports = { errorHandler };
