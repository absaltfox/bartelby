'use strict';

const storage = require('./storage');
const config = require('../config');
const { isIiifImageUrl, proxyUrlFor } = require('./iiif-image-proxy');

const IMAGE_UPLOAD_RE = /^\/uploads\/[^?#]+\.(?:jpe?g|png|gif|webp)$/i;

function shouldSignUploadUrl(value) {
  return config.storage.s3.presignedGetTtlSeconds > 0
    && typeof storage.getPresignedUploadUrl === 'function'
    && typeof value === 'string'
    && IMAGE_UPLOAD_RE.test(value);
}

async function maybeSignUploadUrl(value) {
  if (!shouldSignUploadUrl(value)) return value;
  const signed = await storage.getPresignedUploadUrl(value, config.storage.s3.presignedGetTtlSeconds);
  return signed || value;
}

function parseMetadata(metadata) {
  if (!metadata) return {};
  if (typeof metadata === 'string') {
    try {
      return JSON.parse(metadata);
    } catch (err) {
      return {};
    }
  }
  return { ...metadata };
}

function normalizeMetadataAssets(metadata) {
  const parsed = parseMetadata(metadata);
  if (Array.isArray(parsed.additional_pages)) {
    parsed.additional_pages = parsed.additional_pages.map((page) => storage.resolveStoredUrl(page));
  }
  return parsed;
}

function normalizeDocumentAssets(doc) {
  if (!doc) return doc;
  return {
    ...doc,
    image_path: storage.resolveStoredUrl(doc.image_path),
    metadata: normalizeMetadataAssets(doc.metadata)
  };
}

function normalizeCollectionAssets(collection) {
  if (!collection) return collection;
  return {
    ...collection,
    thumbnail: storage.resolveStoredUrl(collection.thumbnail)
  };
}

// IIIF page images are never sent to the browser as their upstream URL: the
// page gets the Bartelby proxy URL instead, so the CSP `img-src` stays
// `'self' data:` and readers never contact the IIIF host (#72, FR2;
// docs/ui-template-standards.md "IIIF page images"). The proxy URL carries only
// the document id and the page number. When no document id is known, the
// image is dropped rather than leaked (fails closed).
function toIiifProxyUrl(value, documentId, page, size) {
  if (!isIiifImageUrl(value)) return value;
  if (documentId == null) return null;
  return proxyUrlFor(documentId, page, size);
}

async function deliverDocumentAssets(doc, firstPageSize) {
  const normalized = normalizeDocumentAssets(doc);
  if (!normalized) return normalized;
  const metadata = normalized.metadata;
  if (Array.isArray(metadata.additional_pages)) {
    metadata.additional_pages = metadata.additional_pages
      .map((page, index) => toIiifProxyUrl(page, normalized.id, index + 2, 'full'));
  }
  return {
    ...normalized,
    metadata,
    image_path: await maybeSignUploadUrl(toIiifProxyUrl(normalized.image_path, normalized.id, 1, firstPageSize))
  };
}

// One argument only: callers pass these straight to `.map()`, so a second
// parameter would receive the array index.
async function normalizeDocumentAssetsForDelivery(doc) {
  return deliverDocumentAssets(doc, 'full');
}

// List pages show page 1 as a thumbnail, so they ask the proxy for the
// 400-wide IIIF derivative (FR1.5, NFR3).
async function normalizeDocumentAssetsForListDelivery(doc) {
  return deliverDocumentAssets(doc, 'thumb');
}

// `thumbnail_document_id` is computed by the collection thumbnail queries
// (database/models/collections.js) with the same COALESCE order as `thumbnail`.
async function normalizeCollectionAssetsForDelivery(collection) {
  const normalized = normalizeCollectionAssets(collection);
  if (!normalized) return normalized;
  return {
    ...normalized,
    thumbnail: await maybeSignUploadUrl(
      toIiifProxyUrl(normalized.thumbnail, normalized.thumbnail_document_id, 1, 'thumb')
    )
  };
}

module.exports = {
  parseMetadata,
  normalizeMetadataAssets,
  normalizeDocumentAssets,
  normalizeCollectionAssets,
  normalizeDocumentAssetsForDelivery,
  normalizeDocumentAssetsForListDelivery,
  normalizeCollectionAssetsForDelivery,
  maybeSignUploadUrl
};
