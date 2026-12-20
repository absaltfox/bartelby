'use strict';

// GET|HEAD /iiif-images/:documentId/:page[?size=thumb] — the IIIF image proxy
// (#72; utils/iiif-image-proxy.js explains why it exists and its limits).
//
// Mounted directly on `app` beside the /uploads proxy, so it inherits none of
// the status checks the mounted reader routers apply. It therefore decides
// access through the shared buildAccessOpts helper, exactly as /uploads does:
// a pending or rejected session reads as anonymous
// (docs/development-principles.md "Access predicates fail closed", "Guards
// must be symmetric").
//
// Order of checks, matching /uploads (which answers 404 for an unknown file
// before checking access): method, document id, document exists, access, then
// the page lookup and the origin check. Access runs before the page lookup, so
// a viewer who cannot read the document learns nothing about its pages
// (FR1.7). A nonexistent document answers 404 while an unreadable one answers
// with sign-in or 403; /uploads behaves the same way, and that difference is
// accepted for both routes (review R-09).

const express = require('express');
const { documentsAsync } = require('../database/db');
const { buildAccessOpts } = require('../middleware/auth');
const { isBackgroundRequest } = require('../utils/request-kind');
const { asyncHandler } = require('../utils/async-handler');
const logger = require('../utils/logger');
const {
  parsePageParam,
  getPageImage,
  isIiifImageUrl,
  rewriteSize,
  streamIiifImage
} = require('../utils/iiif-image-proxy');

const router = express.Router();

router.all('/:documentId/:page', asyncHandler(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.set('Allow', 'GET, HEAD');
    return res.status(405).end();
  }

  const documentId = parsePageParam(req.params.documentId);
  if (!documentId) return res.status(404).end();

  const doc = await documentsAsync.getById(documentId);
  if (!doc) return res.status(404).end();

  const { userId, isAdmin, accessAll } = buildAccessOpts(req);
  if (!(await documentsAsync.canAccess(documentId, userId, isAdmin, accessAll))) {
    if (!req.isAuthenticated || !req.isAuthenticated()) {
      // Same returnTo rule as /uploads and the guards in middleware/auth.js
      // (#123, FR4.2).
      if (req.method === 'GET' && !isBackgroundRequest(req)) {
        req.session.returnTo = req.originalUrl;
      }
      return res.redirect('/login');
    }
    return res.status(403).end();
  }

  const page = parsePageParam(req.params.page);
  const stored = page ? getPageImage(doc, page) : null;
  if (!stored || !isIiifImageUrl(stored)) return res.status(404).end();

  // Only the fixed size set; anything else is `full` (FR1.5). The rewritten URL
  // is checked against the origin again before it is fetched (FR1.3).
  const size = req.query.size === 'thumb' ? 'thumb' : 'full';
  const target = rewriteSize(stored, size);
  if (!isIiifImageUrl(target)) return res.status(404).end();

  // Logged with the document id and page only: never the upstream URL or the
  // viewer's session (FR1.4).
  const log = (reason, detail) => {
    void logger.warn('iiif-images', `IIIF image proxy: ${reason}.`, {
      documentId,
      page,
      ...detail
    });
  };

  await streamIiifImage(target, req, res, log);
  return undefined;
}));

module.exports = router;
