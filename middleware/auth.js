'use strict';

const passport = require('passport');
const LocalStrategy = require('passport-local').Strategy;
const { usersAsync, userCollectionAccessAsync, roleAtLeast } = require('../database/db');
const { asyncHandler } = require('../utils/async-handler');
const { verifyPassword } = require('../utils/passwords');
const { isBackgroundRequest } = require('../utils/request-kind');

const SQLITE_UTC_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

function parsePasswordChangedTimestamp(value) {
  if (value == null) return NaN;

  const raw = String(value).trim();
  if (!raw) return NaN;

  const candidate = SQLITE_UTC_TIMESTAMP_RE.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;

  const parsed = Date.parse(candidate);
  return Number.isNaN(parsed) ? NaN : parsed;
}

// ── Passport strategy ──────────────────────────────────────────────────────

// The one failure the sign-in throttle counts (routes/auth.js): every other
// strategy outcome is reached only after the password has matched.
const INVALID_CREDENTIALS_MESSAGE = 'Invalid username or password.';

passport.use(new LocalStrategy(
  { usernameField: 'username', passwordField: 'password' },
  async (username, password, done) => {
    try {
      const user = await usersAsync.findByUsername(username.trim().toLowerCase());
      // Verify even when there is no such user, so an unknown username costs
      // the same as a wrong password and timing does not enumerate accounts.
      const match = await verifyPassword(password, user ? user.password_hash : null);
      if (!user || !match) {
        return done(null, false, { message: INVALID_CREDENTIALS_MESSAGE });
      }
      if (user.status === 'pending') {
        return done(null, false, { message: 'pending' });
      }
      if (user.status === 'rejected') {
        return done(null, false, { message: 'Your account request was not approved.' });
      }
      return done(null, user);
    } catch (err) {
      return done(err);
    }
  }
));

passport.serializeUser((user, done) => done(null, user.id));

passport.deserializeUser(async (id, done) => {
  try {
    const user = await usersAsync.findById(id);
    done(null, user || false);
  } catch (err) {
    done(err);
  }
});

// ── Middleware helpers ─────────────────────────────────────────────────────

/** Make req.user available in all EJS templates as `currentUser` */
async function locals(req, res, next) {
  try {
    // Invalidate session if password was changed after authentication.
    // Normalize only naive SQLite UTC timestamps; keep ISO timestamps with an
    // explicit timezone untouched so we do not corrupt valid offsets.
    if (req.isAuthenticated() && req.user.password_changed_at && req.session.authenticatedAt) {
      const changedAt = parsePasswordChangedTimestamp(req.user.password_changed_at);
      if (Number.isNaN(changedAt)) {
        console.warn(`[auth] Could not parse password_changed_at for user ${req.user.id}.`);
      } else if (changedAt > req.session.authenticatedAt) {
        // The column doubles as the session-invalidation clock — usersAsync.reject
        // stamps it too — so the message has to follow the reason, not the column
        // name. Telling a revoked user their password changed is simply false.
        const message = isUsableAccount(req.user)
          ? 'Your password was changed. Please sign in again.'
          : 'Your account is no longer active.';
        return req.logout((err) => {
          if (err) return next(err);
          req.session.authError = message;
          return res.redirect('/login');
        });
      }
    }
    res.locals.currentUser = req.user || null;
    res.locals.isAdmin = req.user?.role === 'admin';
    // Resolve manager status synchronously before next() so templates always
    // see a stable boolean value — never undefined from a late-firing promise.
    if (req.user && req.user.role !== 'admin') {
      try {
        const ids = await userCollectionAccessAsync.getManagerCollectionIds(req.user.id);
        res.locals.managedCollectionIds = ids;
        res.locals.isManager = ids.length > 0;
      } catch {
        res.locals.managedCollectionIds = [];
        res.locals.isManager = false;
      }
    } else {
      res.locals.isManager = false;
      res.locals.managedCollectionIds = [];
    }
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * The single definition of "this account may act".
 *
 * These three middlewares used to disagree: requireAuthApi demanded
 * status === 'active' while requireAuth and optionalAuth merely rejected
 * 'pending' and 'rejected'. With only those three statuses in the schema the
 * two spellings happened to coincide, but any fourth status ('suspended',
 * 'locked') would have passed the HTML surface and failed the API surface.
 * Per docs/development-principles.md § Guards must be symmetric, middleware
 * families must agree on what an unusable account is — so they share this.
 */
function isUsableAccount(user) {
  return !!user && user.status === 'active';
}

// ── Denials: one shape per request kind ────────────────────────────────────
// #123 (FR4): the guards answered page scripts' fetch() calls with redirects
// and HTML error pages, which fetch follows and reads as success, and every
// unauthenticated hit overwrote `returnTo`, so a background poll could send
// the user to raw JSON after sign-in. Per docs/development-principles.md
// "Guards must be symmetric", every guard below denies through these helpers,
// and the request kind comes from the one shared predicate in
// utils/request-kind.js. Page requests keep exactly their previous responses.

const AUTH_REQUIRED_MESSAGE = 'Authentication required.';

/** Remember where to go after sign-in — only for a page navigation (GET). */
function rememberReturnTo(req) {
  if (req.method === 'GET' && !isBackgroundRequest(req)) {
    req.session.returnTo = req.originalUrl;
  }
}

/** Not signed in: 401 JSON for background requests, /login for pages. */
function denyUnauthenticated(req, res) {
  if (isBackgroundRequest(req)) {
    return res.status(401).json({ error: AUTH_REQUIRED_MESSAGE, code: 'auth_required' });
  }
  rememberReturnTo(req);
  return res.redirect('/login');
}

/** Signed in but refused: JSON for background requests, the error page otherwise. */
function deny(req, res, status, message, code) {
  if (isBackgroundRequest(req)) {
    return res.status(status).json({ error: message, code });
  }
  return res.status(status).render('error', { message, error: {} });
}

/** A pending account: 403 JSON for background requests, /pending for pages. */
function denyPending(req, res) {
  if (isBackgroundRequest(req)) {
    return res.status(403).json({ error: 'Account pending approval.', code: 'account_pending' });
  }
  return res.redirect('/pending');
}

// Wait for passport's logout to complete before redirecting — it writes the
// session, and redirecting synchronously alongside it races the store. The
// message is status-derived: 'rejected' is the only status that means "request
// declined", and the whole point of routing every guard through
// isUsableAccount is that a fourth status can appear. A background request
// gets 401 JSON once the session is ended; the message still waits in
// `authError` for the next visit to /login.
function endUnusableSession(req, res, next) {
  const message = req.user && req.user.status === 'rejected'
    ? 'Your account request was not approved.'
    : 'Your account is no longer active.';
  return req.logout((err) => {
    if (err) return next(err);
    req.session.authError = message;
    if (isBackgroundRequest(req)) {
      return res.status(401).json({ error: AUTH_REQUIRED_MESSAGE, code: 'auth_required' });
    }
    return res.redirect('/login');
  });
}

/** Allow unauthenticated visitors through (for world-public content) */
function optionalAuth(req, res, next) {
  if (!req.isAuthenticated()) return next();
  if (req.user.status === 'pending') return denyPending(req, res);
  if (!isUsableAccount(req.user)) return endUnusableSession(req, res, next);
  next();
}

/** Redirect unauthenticated or non-active requests to /login */
function requireAuth(req, res, next) {
  if (!req.isAuthenticated()) return denyUnauthenticated(req, res);
  if (req.user.status === 'pending') return denyPending(req, res);
  if (!isUsableAccount(req.user)) return endUnusableSession(req, res, next);
  next();
}

/** Return 401 JSON for unauthenticated API requests */
function requireAuthApi(req, res, next) {
  if (!req.isAuthenticated() || !isUsableAccount(req.user)) {
    // Same body as the other guards' background denial (#123).
    return res.status(401).json({ error: AUTH_REQUIRED_MESSAGE, code: 'auth_required' });
  }
  next();
}

/** Redirect non-admin requests to / with an error flash */
function requireAdmin(req, res, next) {
  if (!req.isAuthenticated()) return denyUnauthenticated(req, res);
  // Status as well as role. /admin and /manage are mounted behind only the role
  // guards, so without this a revoked admin keeps those surfaces — today that
  // is masked because routes/documents.js is mounted at '/' ahead of them and
  // its optionalAuth status-gates everything after it, but that is mount order,
  // not a guarantee.
  if (!isUsableAccount(req.user)) return endUnusableSession(req, res, next);
  if (req.user.role === 'admin') return next();
  return deny(req, res, 403, 'Admin access required.', 'forbidden');
}

/** Require at least the given role on the collection identified by req.params */
function requireCollectionRole(minRole) {
  return asyncHandler(async (req, res, next) => {
    if (!req.isAuthenticated()) return denyUnauthenticated(req, res);
    if (!isUsableAccount(req.user)) return endUnusableSession(req, res, next);
    if (req.user.role === 'admin') return next();
    const collectionId = parseInt(req.params.collectionId || req.params.id);
    if (isNaN(collectionId)) {
      return deny(req, res, 400, 'Invalid collection.', 'invalid_request');
    }
    const userRole = await userCollectionAccessAsync.getRoleForUser(req.user.id, collectionId);
    if (userRole && roleAtLeast(userRole, minRole)) return next();
    return deny(req, res, 403, 'You do not have permission for this action.', 'forbidden');
  });
}

/** Require at least the given role on any collection the document belongs to */
function requireDocumentRole(minRole) {
  return asyncHandler(async (req, res, next) => {
    if (!req.isAuthenticated()) return denyUnauthenticated(req, res);
    if (!isUsableAccount(req.user)) return endUnusableSession(req, res, next);
    if (req.user.role === 'admin') return next();
    if (req.user.access_all && minRole === 'viewer') return next();
    const docId = parseInt(req.params.id || req.params.documentId);
    if (isNaN(docId)) {
      return deny(req, res, 400, 'Invalid document.', 'invalid_request');
    }
    const hasRole = await userCollectionAccessAsync.hasRoleOnDocumentCollections(req.user.id, docId, minRole);
    if (hasRole) return next();
    return deny(req, res, 403, 'You do not have permission for this action.', 'forbidden');
  });
}

/** Allow admins or users who manage at least one collection */
const requireAdminOrManager = asyncHandler(async (req, res, next) => {
  if (!req.isAuthenticated()) return denyUnauthenticated(req, res);
  if (!isUsableAccount(req.user)) return endUnusableSession(req, res, next);
  if (req.user.role === 'admin') return next();
  const ids = await userCollectionAccessAsync.getManagerCollectionIds(req.user.id);
  if (ids.length > 0) {
    req.managedCollectionIds = ids;
    return next();
  }
  return deny(req, res, 403, 'Admin or collection manager access required.', 'forbidden');
});

// Shared shape consumed by the access-conditions builders and by the
// sentiment research model. Any route needing { userId, isAdmin, accessAll }
// should call this rather than re-deriving from req.user — keeps the
// access-all model singly owned.
function buildAccessOpts(req) {
  const u = (req && req.user) || null;
  // An unusable account reads as anonymous rather than as itself. Routes behind
  // requireAuth never reach this with a rejected user, but optionalAuth routes
  // and any handler registered directly on `app` (the /uploads proxy) do — and
  // a rejected user must not keep the grants their session was carrying.
  if (!isUsableAccount(u)) {
    return { userId: null, isAdmin: false, accessAll: false };
  }
  return {
    userId: u.id,
    isAdmin: u.role === 'admin',
    accessAll: !!u.access_all
  };
}

module.exports = {
  passport,
  INVALID_CREDENTIALS_MESSAGE,
  locals,
  parsePasswordChangedTimestamp,
  isUsableAccount,
  requireAuth,
  optionalAuth,
  requireAuthApi,
  requireAdmin,
  requireCollectionRole,
  requireDocumentRole,
  requireAdminOrManager,
  buildAccessOpts
};
