'use strict';

const config = require('../../config');
const { fetchWithTimeout } = require('../http-client');

// Thin JSON fetch for IIIF Presentation manifests and JSON detail endpoints.
// Kept separate from the pure parser (utils/iiif/parser.js) so parsing stays
// I/O-free and unit-testable. IIIF servers answer to `application/ld+json`;
// UBC's manifest host also accepts plain JSON. The api key (UBC Search API
// secret) is passed as a `?api_key=` query param and must never be logged.
//
// Every thrown error carries `status` (the HTTP status, or null for a network
// error or timeout) and `transient` (boolean), so callers classify by status
// and never by message text. The message embeds the URL, and an item id whose
// dashed form contains "503" used to make a permanent 500 look retryable
// (R-01, intent 261221-ubc-dams-migration; utils/iiif/sources/ubc-oc.js
// classifyManifestResult).
const TRANSIENT_STATUSES = new Set([408, 429, 502, 503, 504, 529]);

function fetchError(message, status, transient) {
  const err = new Error(message);
  err.status = status;
  err.transient = transient;
  return err;
}

async function fetchIiifJson(url, opts = {}) {
  const timeoutMs = opts.timeoutMs != null ? opts.timeoutMs : config.iiif.requestTimeoutMs;
  const target = new URL(url);
  if (opts.apiKey) target.searchParams.set('api_key', opts.apiKey);

  const headers = {
    Accept: opts.accept || 'application/ld+json, application/json;q=0.9, */*;q=0.5',
    ...(opts.headers || {})
  };

  let resp;
  try {
    resp = await fetchWithTimeout(target.toString(), { timeoutMs, redirect: 'follow', headers });
  } catch (err) {
    // A network error or timeout never reached the server: transient. The
    // message keeps the ETIMEDOUT / fetch failed token for older callers.
    throw fetchError(`IIIF_JSON_FETCH_FAILED: ${err.message}`, null, true);
  }
  if (!resp.ok) {
    throw fetchError(
      `IIIF_JSON_FETCH_FAILED: ${resp.status} fetching ${url}`,
      resp.status,
      TRANSIENT_STATUSES.has(resp.status)
    );
  }
  try {
    return await resp.json();
  } catch (err) {
    // A 200 whose body is not JSON is a definitive answer, not a blip.
    throw fetchError(`IIIF_JSON_FETCH_FAILED: invalid JSON from ${url}: ${err.message}`, resp.status, false);
  }
}

module.exports = { fetchIiifJson, TRANSIENT_STATUSES };
