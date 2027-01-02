'use strict';

const logger = require('./logger');

const MAX_RETRIES = 3;
const COOLDOWN_MS = 2000;
const BATCH_POLL_MS = 30000;

// An error that says whether it is transient (utils/iiif/client.js sets
// `err.transient` from the HTTP status) is believed; the substring check below
// is the fallback for every other caller. The fallback matches digits anywhere
// in the message, so a URL holding "503" could make a permanent failure look
// retryable (R-01, intent 261221-ubc-dams-migration).
function isTransientError(err) {
  if (err && typeof err.transient === 'boolean') return err.transient;
  const msg = (err.message || String(err)).toLowerCase();
  return msg.includes('etimedout')
    || msg.includes('econnreset')
    || msg.includes('econnrefused')
    || msg.includes('socket hang up')
    || msg.includes('fetch failed')
    || msg.includes('rate limit')
    || msg.includes('429')
    || msg.includes('529')
    || msg.includes('overloaded')
    || msg.includes('503');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Intent 261230 FR9.1: up to 5 attempts per database write with 1s, 2s, 4s,
// 8s backoff; the cap matches the IIIF sync's five transient requeues
// (utils/worker-iiif.js). Shared by the authority suggestion worker and the
// authority repair, which stopped on a Turso `HTTP status 429` in production
// on 2027-01-01 (docs/background-jobs.md "Authority suggestion failure
// visibility & retry"). `fn` must be safe to run again: each caller wraps a
// whole transaction or a single idempotent write.
const TRANSIENT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];

async function withTransientRetry(fn, { label = 'worker' } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (attempt > TRANSIENT_RETRY_DELAYS_MS.length || !isTransientError(err)) throw err;
      console.warn(`[${label}] transient error (attempt ${attempt}), retrying: ${err.message}`);
      // Called through the module export so a test can spy on the backoff
      // alone; spying on global setTimeout also caught unrelated 1000 ms
      // timers and made the repair's retry tests flaky (review R-15).
      await module.exports.sleep(TRANSIENT_RETRY_DELAYS_MS[attempt - 1]);
    }
  }
}

function makeJobLogger(job, transcriptionJobsAsync) {
  const ts = () => new Date().toISOString();
  return async (msg) => {
    const line = `[${ts()}] ${msg}\n`;
    await transcriptionJobsAsync.appendLog(job.id, line);
    void logger.info('worker-job', msg, {
      jobType: 'transcription',
      jobId: job.id,
      documentId: job.document_id
    });
  };
}

function makeExtractionLogger(job, extractionJobs) {
  const ts = () => new Date().toISOString();
  return async (message) => {
    const line = `[${ts()}] ${message}\n`;
    await extractionJobs.appendLog(job.id, line);
    console.log(`[extraction-worker] job ${job.id}: ${message}`);
  };
}

async function resolveRuntimeConfig(job, logLine) {
  const { settingsAsync, userApiKeysAsync } = require('../database/db');
  const cfg = await settingsAsync.getAll();
  const providerName = job.provider || cfg.default_provider || 'openai';
  const temperature = job.temperature != null ? job.temperature : null;
  const runtimeConfig = {};

  if (job.provider_key_scope === 'user') {
    const key = await userApiKeysAsync.getResolvedForUser(job.user_api_key_id, job.requested_by_user_id);
    if (!key) {
      throw new Error('The personal API key for this transcription job is no longer available.');
    }
    runtimeConfig.apiKey = key.api_key;
    if (key.model) runtimeConfig.model = key.model;
    if (key.vision_model) runtimeConfig.visionModel = key.vision_model;
    if (key.utility_model) runtimeConfig.utilityModel = key.utility_model;
    await logLine(`Using personal API key: ${key.label}`);
  } else if (job.provider_key_scope === 'system') {
    await logLine('Using system AI credentials');
  }

  if (providerName === 'vertex' && job.job_kind === 'batch') {
    await logLine('Vertex batch transport uses Google Cloud bearer credentials and Cloud Storage staging.');
  }

  await logLine(`Provider: ${providerName}, Model: ${job.model || runtimeConfig.model || 'default'}`);
  return { providerName, temperature, runtimeConfig };
}

module.exports = {
  MAX_RETRIES,
  COOLDOWN_MS,
  BATCH_POLL_MS,
  isTransientError,
  sleep,
  TRANSIENT_RETRY_DELAYS_MS,
  withTransientRetry,
  makeJobLogger,
  makeExtractionLogger,
  resolveRuntimeConfig
};
