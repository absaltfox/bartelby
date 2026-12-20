'use strict';

// IIIF image proxy (#72). Bartelby serves IIIF page images from its own origin
// so the Content-Security-Policy `img-src` stays `'self' data:` and readers'
// browsers never contact the IIIF host (DEPLOY.md "IIIF images").
//
// It is deliberately not an open fetcher: it only ever fetches the URL stored
// for a document page, only when that URL is on the origin of
// UBC_OC_IMAGE_BASE, and only after the route has checked the viewer's access
// exactly as /uploads does (docs/development-principles.md "Access predicates
// fail closed", "Guards must be symmetric"). The route is routes/iiif-images.js;
// this module holds the pure helpers it uses and the streaming core.
//
// Limits (intent 261220-iiif-images-panel, FR1.4 and NFR1): 15 s for the
// upstream headers and for any mid-body stall, the 25 MB image limit shared
// with transcription (config.iiif.maxImageBytes), and at most 8 upstream
// fetches at once per process, a further request waiting up to 15 s for a slot.
// `settings` is exported so tests can lower the timeouts; nothing else writes it.

const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const config = require('../config');

const settings = {
  timeoutMs: 15000,
  slotWaitMs: 15000,
  maxConcurrent: 8,
  maxBytes: config.iiif.maxImageBytes
};

// Raster types only: an SVG served from our own origin could carry script.
const RASTER_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

// The IIIF Image API size segment of a stored page URL
// (`.../full/<size>/0/default.jpg`, utils/iiif/sources/ubc-oc.js).
const IMAGE_API_SIZE_RE = /\/full\/[^/]+\/0\/default\.jpg$/;
const THUMB_SIZE = '400,';

function explicitPort(url) {
  if (url.port) return url.port;
  if (url.protocol === 'https:') return '443';
  if (url.protocol === 'http:') return '80';
  return '';
}

// Read at call time, so the origin always follows the loaded configuration.
function getIiifImageOrigin() {
  let parsed;
  try {
    parsed = new URL(String(config.iiif.ubcImageBase || ''));
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  return { protocol: parsed.protocol, hostname: parsed.hostname.toLowerCase(), port: explicitPort(parsed) };
}

// Parsed-URL comparison of scheme, host and port; never a string prefix, so
// `https://iiif.library.ubc.ca.evil.test` and `https://iiif.library.ubc.ca@evil.test`
// are refused (FR1.3, review R-03).
function isIiifImageUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  const origin = getIiifImageOrigin();
  if (!origin) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  return parsed.protocol === origin.protocol
    && parsed.hostname.toLowerCase() === origin.hostname
    && explicitPort(parsed) === origin.port;
}

// A positive integer, written plainly; anything else is null (FR1.7).
function parsePageParam(raw) {
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function readAdditionalPages(metadata) {
  let parsed = metadata;
  if (typeof metadata === 'string') {
    try {
      parsed = JSON.parse(metadata);
    } catch {
      return [];
    }
  }
  return parsed && Array.isArray(parsed.additional_pages) ? parsed.additional_pages : [];
}

// Page 1 is `image_path`; page n >= 2 is `metadata.additional_pages[n-2]`.
function getPageImage(doc, page) {
  if (!doc || !Number.isInteger(page) || page < 1) return null;
  const value = page === 1 ? doc.image_path : readAdditionalPages(doc.metadata)[page - 2];
  return typeof value === 'string' && value ? value : null;
}

// `thumb` asks the IIIF server for a 400-wide derivative by replacing the size
// segment, whatever it holds. Any other size, or a URL not in Image API form,
// is returned unchanged rather than guessed at (FR1.5).
function rewriteSize(url, size) {
  if (size !== 'thumb') return url;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (!IMAGE_API_SIZE_RE.test(parsed.pathname)) return url;
  parsed.pathname = parsed.pathname.replace(IMAGE_API_SIZE_RE, `/full/${THUMB_SIZE}/0/default.jpg`);
  return parsed.toString();
}

// The Bartelby URL for a document page; it never carries the upstream URL.
function proxyUrlFor(documentId, page, size) {
  const base = `/iiif-images/${documentId}/${page}`;
  return size === 'thumb' ? `${base}?size=thumb` : base;
}

// Per-process slot pool. Each slot comes with a release function that is safe
// to call more than once: only the first call has an effect (review R-08).
function createSlotPool(limits) {
  let inUse = 0;
  const waiters = [];

  function makeRelease() {
    let released = false;
    return function release() {
      if (released) return;
      released = true;
      const next = waiters.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(makeRelease());
        return;
      }
      inUse -= 1;
    };
  }

  function acquire() {
    if (inUse < limits.maxConcurrent) {
      inUse += 1;
      return Promise.resolve(makeRelease());
    }
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index !== -1) waiters.splice(index, 1);
        resolve(null);
      }, limits.slotWaitMs);
      if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
      waiters.push(waiter);
    });
  }

  return {
    acquire,
    inUse: () => inUse,
    waiting: () => waiters.length
  };
}

const slotPool = createSlotPool(settings);

function allowedType(header) {
  const type = String(header || '').split(';')[0].trim().toLowerCase();
  return RASTER_TYPES.has(type) ? type : null;
}

function declaredLength(header) {
  if (header == null) return null;
  const trimmed = String(header).trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

function discardBody(upstream) {
  if (upstream && upstream.body) upstream.body.cancel().catch(() => {});
}

function refuse(res, status) {
  if (res.headersSent || res.destroyed) return;
  res.status(status).end();
}

// Checks the upstream status, type and declared size before any byte is sent
// (FR1.4). Returns the response headers to send, or null after refusing.
function vetUpstream(upstream, res, log) {
  const { status } = upstream;
  if ((status >= 300 && status < 400) || upstream.type === 'opaqueredirect') {
    log('upstream redirect refused', { status });
    refuse(res, 502);
    return null;
  }
  if (status === 404) {
    log('upstream image not found', { status });
    refuse(res, 404);
    return null;
  }
  if (!upstream.ok) {
    log('upstream error status', { status });
    refuse(res, 502);
    return null;
  }
  const type = allowedType(upstream.headers.get('content-type'));
  if (!type) {
    log('upstream type refused', {});
    refuse(res, 502);
    return null;
  }
  // Node's fetch decodes a compressed body itself, so when the upstream still
  // sends one despite `Accept-Encoding: identity` its Content-Length counts the
  // compressed bytes, not the bytes the viewer gets. Such a length is neither
  // forwarded nor used for the up-front check; the streaming counter below
  // applies the 25 MB limit to the decoded bytes actually sent (review R-02,
  // FR1.1, FR1.4).
  const encoding = String(upstream.headers.get('content-encoding') || '').trim().toLowerCase();
  const encoded = encoding !== '' && encoding !== 'identity';
  const length = encoded ? null : declaredLength(upstream.headers.get('content-length'));
  if (length !== null && length > settings.maxBytes) {
    log('upstream declared size over limit', { length });
    refuse(res, 502);
    return null;
  }
  return { type, length };
}

// Fetches `url` and streams it to `res`. The caller has already checked access,
// the page and the origin. `log(reason, detail)` records a failure; it must not
// receive the upstream URL or the viewer's session.
async function streamIiifImage(url, req, res, log) {
  const isHead = req.method === 'HEAD';
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableFinished) clientGone = true;
  });

  const release = await slotPool.acquire();
  if (!release) {
    log('no proxy slot free in time', {});
    if (!clientGone) {
      res.set('Retry-After', '5');
      refuse(res, 503);
    }
    return;
  }

  const controller = new AbortController();
  let timer = null;
  const armTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), settings.timeoutMs);
  };
  // Every exit path ends here: finish, viewer abort, upstream failure or
  // stall, the size limit, and thrown errors. `release` is idempotent.
  const done = () => {
    clearTimeout(timer);
    release();
  };
  res.once('finish', done);
  res.once('close', () => {
    controller.abort();
    done();
  });
  if (clientGone || res.destroyed) {
    controller.abort();
    done();
    return;
  }

  let upstream;
  armTimer();
  try {
    // Node's fetch sends no cookies; nothing from the viewer's request is
    // forwarded, Range included (FR1.3, FR1.6). Redirects are not followed.
    // `Accept-Encoding: identity` replaces fetch's default `gzip, deflate`, so
    // the upstream Content-Length describes the bytes we pass on (review R-02).
    upstream = await fetch(url, {
      method: isHead ? 'HEAD' : 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: 'image/*', 'Accept-Encoding': 'identity' }
    });
  } catch (err) {
    done();
    if (!clientGone) {
      log(controller.signal.aborted ? 'upstream timed out' : 'upstream request failed', { error: err?.cause?.code || err?.name });
      refuse(res, 502);
    }
    return;
  }
  clearTimeout(timer);

  const vetted = vetUpstream(upstream, res, log);
  if (!vetted) {
    discardBody(upstream);
    done();
    return;
  }

  res.status(200);
  res.setHeader('Content-Type', vetted.type);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (vetted.length !== null) res.setHeader('Content-Length', String(vetted.length));

  if (isHead || !upstream.body) {
    discardBody(upstream);
    res.end();
    done();
    return;
  }

  // Count while streaming: an upstream with no Content-Length is cut before
  // more than the limit reaches the viewer. A 200 is already on the wire, so the
  // only signal left is a truncated response, which fires the image `error`
  // event and so the page fallback (FR1.4, review R-04; FR5).
  let received = 0;
  const limiter = new Transform({
    transform(chunk, encoding, callback) {
      received += chunk.length;
      if (received > settings.maxBytes) {
        callback(new Error('IIIF_IMAGE_TOO_LARGE'));
        return;
      }
      armTimer();
      callback(null, chunk);
    }
  });

  armTimer();
  try {
    await pipeline(Readable.fromWeb(upstream.body), limiter, res);
  } catch (err) {
    if (!clientGone) {
      log(err?.message === 'IIIF_IMAGE_TOO_LARGE' ? 'upstream body over limit' : 'upstream body failed', {
        error: err?.message === 'IIIF_IMAGE_TOO_LARGE' ? undefined : (err?.code || err?.name)
      });
    }
    controller.abort();
    if (!res.destroyed) res.destroy();
  } finally {
    done();
  }
}

module.exports = {
  settings,
  RASTER_TYPES,
  getIiifImageOrigin,
  isIiifImageUrl,
  parsePageParam,
  getPageImage,
  rewriteSize,
  proxyUrlFor,
  createSlotPool,
  slotPool,
  streamIiifImage
};
