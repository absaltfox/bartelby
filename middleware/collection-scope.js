'use strict';

// requireInCollection / requireAllInCollection — the manage knowledge routes'
// item-in-collection guard (#125, NFR1).
//
// Mounted after requireAdminOrManager (routes/manage.js) and
// requireCollectionRole('manager') (routes/manage-knowledge.js), so the user
// already holds manager-or-better on the collection in the URL. This guard
// adds the per-item half: the item named by the request must be in that
// collection, per the checks in database/models/collection-scope.js.
//
// An out-of-scope item, a missing item, a malformed id and a non-integer
// collection id all get exactly the response a nonexistent route gets — 404
// JSON for background requests (utils/request-kind.js), otherwise the 404
// page server.js renders — so existence is never disclosed
// (docs/knowledge-graph-design.md "Relaxed-auth pattern for in-scope POSTs";
// docs/development-principles.md "Access predicates fail closed"). A bulk
// request with any out-of-scope id is refused whole before any write.

const { asyncHandler } = require('../utils/async-handler');
const { isBackgroundRequest } = require('../utils/request-kind');
const { toPositiveInt } = require('../database/models/collection-scope');

// Same cap the admin bulk handlers and middleware/curator-permissions.js
// enforce; checked before any per-id query so a large payload cannot force
// unbounded DB work.
const BULK_CAP = 200;

const KIND_TO_CHECK = {
  citation: 'citationInCollection',
  suggestion: 'suggestionInCollection',
  entity: 'entityInCollection',
  authority: 'authorityWhollyInCollection'
};

function sendNotFound(req, res) {
  if (isBackgroundRequest(req)) {
    return res.status(404).json({ error: 'Not found.', code: 'not_found' });
  }
  return res.status(404).render('error', { message: 'Page not found', error: {} });
}

function sendBadRequest(req, res, message) {
  if (isBackgroundRequest(req)) {
    return res.status(400).json({ error: message, code: 'bad_request' });
  }
  return res.status(400).render('error', { message, error: {} });
}

// Normalizes a bulk body field (array, or a single form value) to unique
// positive integers in request order.
function parseIdList(value) {
  const raw = Array.isArray(value) ? value : (value != null && value !== '' ? [value] : []);
  const ids = [];
  const seen = new Set();
  for (const item of raw) {
    const id = toPositiveInt(typeof item === 'number' ? item : String(item));
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

// `checks` is the collectionScopeAsync object (or a test double), resolved
// lazily so requiring this module never opens the database.
function createCollectionScopeMiddleware(checksOrGetter) {
  const getChecks = typeof checksOrGetter === 'function'
    ? checksOrGetter
    : () => checksOrGetter;

  function checkFor(kind, label) {
    const methodName = KIND_TO_CHECK[kind];
    if (!methodName) throw new Error(`${label}: unknown kind "${kind}"`);
    return methodName;
  }

  function requireInCollection(kind, paramName) {
    const methodName = checkFor(kind, 'requireInCollection');
    return asyncHandler(async (req, res, next) => {
      const collectionId = toPositiveInt(req.params.collectionId);
      const id = toPositiveInt(req.params[paramName]);
      if (!collectionId || !id) return sendNotFound(req, res);
      const inScope = await getChecks()[methodName](id, collectionId);
      if (!inScope) return sendNotFound(req, res);
      req.collectionScopeId = collectionId;
      return next();
    });
  }

  function requireAllInCollection(kind, fieldName) {
    const methodName = checkFor(kind, 'requireAllInCollection');
    return asyncHandler(async (req, res, next) => {
      const collectionId = toPositiveInt(req.params.collectionId);
      if (!collectionId) return sendNotFound(req, res);
      const ids = parseIdList(req.body && req.body[fieldName]);
      if (!ids.length) return sendBadRequest(req, res, 'No ids provided.');
      if (ids.length > BULK_CAP) return sendBadRequest(req, res, `Too many ids (cap ${BULK_CAP}).`);
      const check = getChecks()[methodName];
      const results = await Promise.all(ids.map((id) => check(id, collectionId)));
      if (results.some((inScope) => !inScope)) return sendNotFound(req, res);
      req.collectionScopeId = collectionId;
      req.collectionScopedIds = ids;
      return next();
    });
  }

  return { requireInCollection, requireAllInCollection };
}

const defaultMiddleware = createCollectionScopeMiddleware(
  () => require('../database/db').collectionScopeAsync
);

module.exports = {
  createCollectionScopeMiddleware,
  requireInCollection: defaultMiddleware.requireInCollection,
  requireAllInCollection: defaultMiddleware.requireAllInCollection,
  sendNotFound,
  parseIdList,
  BULK_CAP
};
