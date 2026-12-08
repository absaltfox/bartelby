'use strict';

// One-time session notice (#122; docs/ui-template-standards.md "Feedback
// States"). middleware/csrf.js stores "Your session expired..." in
// `req.session.sessionNotice` before redirecting a failed form post to `/`.
// This moves it into `res.locals.sessionNotice` for the shared header to render
// and removes it from the session, so it shows exactly once, on whatever page
// the user lands on, and never lingers to surface later on /login.
//
// Only rendered pages consume it: a background request or an asset fetch that
// happens to land between the redirect and the page load must not swallow it.

function sessionNotice(req, res, next) {
  const session = req.session;
  if (!session || !session.sessionNotice) return next();
  if (req.method !== 'GET') return next();

  const originalRender = res.render;
  res.render = function renderWithSessionNotice(view, options, callback) {
    if (session.sessionNotice) {
      res.locals.sessionNotice = session.sessionNotice;
      delete session.sessionNotice;
    }
    return originalRender.call(this, view, options, callback);
  };
  next();
}

module.exports = { sessionNotice };
