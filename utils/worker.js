// Background transcription worker — polls the jobs queue every 5 seconds
// and processes one job at a time, with retry for transient errors.

const logger = require('./logger');
const { describeError } = require('./error-detail');
const { BATCH_POLL_MS, isTransientError } = require('./worker-runtime');
const {
  runTranscriptionWorkerCycle,
  pollRunningTranscriptionBatches
} = require('./worker-transcription');
const {
  runExtractionWorkerCycle,
  pollRunningExtractionBatches
} = require('./worker-extraction');
const { runIiifSyncCycle } = require('./worker-iiif');
const { runIiifCheckCycle } = require('./worker-iiif-check');
const { runAuthorityResolutionWorkerCycle } = require('./worker-authority-resolution');
const { runAuthoritySuggestionWorkerCycle } = require('./worker-authority-suggestion');
// runScheduledAnalytics holds its own module-level concurrency lock;
// importing it here keeps the worker thin and avoids duplicating lock state.
const { runScheduledAnalytics } = require('./analytics');

let busy = false;
let batchPollBusy = false;
let extractionBatchPollBusy = false;
let importBusy = false;
let extractionBusy = false;
let authorityResolutionBusy = false;
let authoritySuggestionBusy = false;
let titleBackfillBusy = false;
let sentimentExtractionBusy = false;
let sentimentBatchPollBusy = false;
let sentimentReconciliationBusy = false;
let sentimentClusteringBusy = false;
let iiifSyncBusy = false;
let iiifCheckBusy = false;

const IMPORT_TIMEOUT_MINUTES = 200; // must exceed the 180-min pdftoppm timeout on ephemeral machines

function startWorker() {
  setInterval(tick, 5000);
  setInterval(tickImportSubmissionJobs, 5000);
  setInterval(tickImportRenderJobs, 5000);
  setInterval(tickGroupingJobs, 5000);
  setInterval(tickExtractionJobs, 5000);
  setInterval(tickAuthorityResolutionJobs, 5000);
  setInterval(tickAuthoritySuggestionJobs, BATCH_POLL_MS);
  setInterval(tickTitleBackfillJobs, 5000);
  setInterval(tickIiifSyncJobs, 5000);
  setInterval(tickIiifCheckJobs, 5000);
  setInterval(pollRunningBatches, BATCH_POLL_MS);
  setInterval(pollRunningGroupingBatches, BATCH_POLL_MS);
  setInterval(pollRunningExtractionBatchesTick, BATCH_POLL_MS);
  setInterval(tickSentimentExtractionJobs, 5000);
  setInterval(pollRunningSentimentBatchesTick, BATCH_POLL_MS);
  const reconciliationMs = parseInt(process.env.SENTIMENT_RECONCILIATION_INTERVAL_MS, 10);
  const reconciliationIntervalMs = Number.isFinite(reconciliationMs) ? reconciliationMs : 600000;
  if (reconciliationIntervalMs > 0) {
    setInterval(tickSentimentReconciliation, reconciliationIntervalMs);
  }
  setInterval(tickSentimentClusteringJobs, 5000);
  setInterval(checkStaleImportJobs, 60000);
  setInterval(async () => {
    try {
      const { importJobsAsync, iiifSourcesAsync } = require('../database/db');
      await importJobsAsync.requeueStaleJobs();
      await iiifSourcesAsync.requeueStaleJobs();
      // IIIF repository checks (intent 261221-ubc-dams-migration, R-03).
      await iiifSourcesAsync.requeueStaleChecks();
    } catch (err) {
      // Non-fatal
    }
  }, 60000);
  setInterval(cleanExpiredMfaTokens, 60 * 60 * 1000);

  const ANALYTICS_INTERVAL_MS = 15 * 60 * 1000;

  setInterval(async () => {
    try {
      // runScheduledAnalytics() is guarded by its own module-level concurrency
      // lock (_analyticsRunning in utils/analytics.js).  No local flag needed here.
      await runScheduledAnalytics();
    } catch (err) {
      void logger.error('worker', 'Scheduled analytics run failed.', { error: describeError(err) });
    }
  }, ANALYTICS_INTERVAL_MS);

  void logger.info('worker', 'Analytics scheduler started.', { intervalMinutes: 15 });
  void logger.info('worker', 'Background worker started.', {
    transcriptionPollMs: 5000,
    batchPollMs: BATCH_POLL_MS
  });
}

async function cleanExpiredMfaTokens() {
  try {
    const { mfaRememberTokensAsync } = require('../database/db');
    await mfaRememberTokensAsync.deleteExpired();
  } catch (err) {
    // Non-fatal
  }
}

async function checkStaleImportJobs() {
  try {
    const { importJobsAsync } = require('../database/db');
    const staleJobs = await importJobsAsync.getTimedOutProcessingJobs(IMPORT_TIMEOUT_MINUTES);
    for (const job of staleJobs) {
      void logger.warn('worker', 'Import job timed out.', {
        jobType: 'import',
        jobId: job.id,
        timeoutMinutes: IMPORT_TIMEOUT_MINUTES
      });
      await importJobsAsync.markFailed(job.id, `Worker timed out after ${IMPORT_TIMEOUT_MINUTES} minutes`);
    }
  } catch (err) {
    // Non-fatal — will retry on next interval
  }
}

async function tick() {
  if (busy) return;
  busy = true;
  try {
    await runTranscriptionWorkerCycle();
  } catch (err) {
    void logger.error('worker', 'Transcription worker cycle failed.', { error: describeError(err) });
  } finally {
    busy = false;
  }
}

async function pollRunningBatches() {
  if (batchPollBusy) return;
  batchPollBusy = true;
  try {
    await pollRunningTranscriptionBatches();
  } catch (err) {
    console.error('[worker] Failed to poll running batch jobs:', describeError(err));
  } finally {
    batchPollBusy = false;
  }
}

async function pollRunningExtractionBatchesTick() {
  if (extractionBatchPollBusy) return;
  extractionBatchPollBusy = true;
  try {
    await pollRunningExtractionBatches();
  } catch (err) {
    console.error('[worker] Failed to poll running extraction batch jobs:', describeError(err));
  } finally {
    extractionBatchPollBusy = false;
  }
}

async function tickExtractionJobs() {
  if (extractionBusy) return;
  extractionBusy = true;
  try {
    await runExtractionWorkerCycle();
  } catch (err) {
    console.error('[worker] extraction worker cycle failed:', describeError(err));
  } finally {
    extractionBusy = false;
  }
}

async function tickIiifSyncJobs() {
  if (iiifSyncBusy) return;
  iiifSyncBusy = true;
  try {
    await runIiifSyncCycle();
  } catch (err) {
    console.error('[worker] IIIF sync cycle failed:', describeError(err));
  } finally {
    iiifSyncBusy = false;
  }
}

// Admin-started IIIF "Check repository" jobs (intent 261221-ubc-dams-migration,
// FR5). Its own busy flag, so a long check never blocks the sync tick or the
// reverse (docs/background-jobs.md "Adding a New Worker Task").
async function tickIiifCheckJobs() {
  if (iiifCheckBusy) return;
  iiifCheckBusy = true;
  try {
    await runIiifCheckCycle();
  } catch (err) {
    console.error('[worker] IIIF repository check cycle failed:', describeError(err));
  } finally {
    iiifCheckBusy = false;
  }
}

async function tickAuthoritySuggestionJobs() {
  if (authoritySuggestionBusy) return;
  authoritySuggestionBusy = true;
  try {
    await runAuthoritySuggestionWorkerCycle();
  } catch (err) {
    console.error('[worker] authority suggestion worker cycle failed:', describeError(err));
  } finally {
    authoritySuggestionBusy = false;
  }
}

async function tickTitleBackfillJobs() {
  if (titleBackfillBusy) return;
  titleBackfillBusy = true;
  try {
    const { runTitleBackfillCycle } = require('./worker-title-backfill');
    await runTitleBackfillCycle();
  } catch (err) {
    console.error('[worker] title backfill cycle failed:', describeError(err));
  } finally {
    titleBackfillBusy = false;
  }
}

async function tickSentimentExtractionJobs() {
  if (sentimentExtractionBusy) return;
  sentimentExtractionBusy = true;
  try {
    const { runSentimentExtractionCycle } = require('./worker-sentiment');
    await runSentimentExtractionCycle();
  } catch (err) {
    console.error('[worker] sentiment extraction cycle failed:', describeError(err));
  } finally {
    sentimentExtractionBusy = false;
  }
}

async function pollRunningSentimentBatchesTick() {
  if (sentimentBatchPollBusy) return;
  sentimentBatchPollBusy = true;
  try {
    const { pollRunningSentimentBatches } = require('./worker-sentiment');
    await pollRunningSentimentBatches();
  } catch (err) {
    console.error('[worker] sentiment batch poll failed:', describeError(err));
  } finally {
    sentimentBatchPollBusy = false;
  }
}

async function tickSentimentReconciliation() {
  if (sentimentReconciliationBusy) return;
  sentimentReconciliationBusy = true;
  try {
    const { reconcileSentimentBatches } = require('./worker-sentiment-reconciliation');
    await reconcileSentimentBatches({ source: 'tick' });
  } catch (err) {
    console.error('[worker] sentiment reconciliation tick failed:', describeError(err));
  } finally {
    sentimentReconciliationBusy = false;
  }
}

async function tickSentimentClusteringJobs() {
  if (sentimentClusteringBusy) return;
  sentimentClusteringBusy = true;
  try {
    const { processQueuedClusteringRun } = require('./worker-sentiment-clustering');
    await processQueuedClusteringRun();
  } catch (err) {
    console.error('[worker] sentiment clustering tick failed:', describeError(err));
  } finally {
    sentimentClusteringBusy = false;
  }
}

async function tickAuthorityResolutionJobs() {
  if (authorityResolutionBusy) return;
  authorityResolutionBusy = true;
  try {
    await runAuthorityResolutionWorkerCycle();
  } catch (err) {
    console.error('[worker] authority resolution worker cycle failed:', describeError(err));
  } finally {
    authorityResolutionBusy = false;
  }
}

async function tickImportSubmissionJobs() {
  if (importBusy) return;
  importBusy = true;

  const { importJobsAsync } = require('../database/db');
  let job = null;

  try {
    job = await importJobsAsync.claimNextQueuedSubmission();
    if (!job) return;

    console.log(`[worker] import job ${job.id}: starting durable submission processing`);
    const { processImportSubmissionJob } = require('./import-submission');
    await processImportSubmissionJob(job);
    console.log(`[worker] import job ${job.id}: submission processing complete`);
  } catch (err) {
    console.error('[worker] import submission job failed:', describeError(err));
    if (job) {
      await importJobsAsync.markFailed(job.id, err.message);
    }
  } finally {
    importBusy = false;
  }
}

let importRenderBusy = false;
async function tickImportRenderJobs() {
  if (importRenderBusy) return;
  importRenderBusy = true;

  const { importJobsAsync } = require('../database/db');
  const config = require('../config');
  const storage = require('../utils/storage');
  const { spawnLocalPdfWorker } = require('../utils/import-workflow');

  let job = null;
  let localRenderHandled = false;
  try {
    job = await importJobsAsync.claimNextQueuedRender();
    if (!job) return;

    console.log(`[worker] import job ${job.id}: starting PDF render processing`);
    const pdfTempFile = job.file_path; // As stored, without path context

    const useEphemeralMachine = config.flyMachines.enabled && config.storage.driver === 's3';
    
    if (useEphemeralMachine) {
      try {
        const flyMachines = require('./fly-machines');
        const machineId = await flyMachines.runEphemeralWorker(job.id);
        await importJobsAsync.updateMachineId(job.id, machineId);
        try { storage.deleteTempFile(pdfTempFile); } catch (e) {}
        // We do not mark the job complete here; the ephemeral worker does it.
      } catch (err) {
        throw new Error(`Failed to launch worker: ${err.message}`);
      }
    } else {
      // Local path: send heartbeats while processing
      let heartbeatInterval = null;
      try {
        heartbeatInterval = setInterval(() => {
          importJobsAsync.updateHeartbeat(job.id).catch(() => {});
        }, 30000);

        await new Promise((resolve, reject) => {
          spawnLocalPdfWorker({
            pdfTempFile,
            jobRef: job.id,
            originalName: job.original_name,
            onProgress: (msg) => {
              importJobsAsync.updateProgress(job.id, {
                page_count: msg.pageCount,
                pages_rendered: msg.pagesRendered
              }).catch(() => {});
            },
            onDone: (msg) => {
              importJobsAsync.markDone(job.id, msg.pages)
                .then(() => {
                  localRenderHandled = true;
                  console.log(`[worker] PDF render "${job.original_name}" job ${job.id} completed.`);
                  resolve();
                })
                .catch(reject);
            },
            onFailed: (error) => {
              importJobsAsync.markFailed(job.id, error)
                .then(() => {
                  localRenderHandled = true;
                  resolve();
                })
                .catch(reject);
            }
          });
        });
      } finally {
        if (heartbeatInterval) clearInterval(heartbeatInterval);
      }
    }
  } catch (err) {
    console.error('[worker] PDF render job failed:', describeError(err));
    if (job && !localRenderHandled) await importJobsAsync.markFailed(job.id, err.message);
  } finally {
    importRenderBusy = false;
  }
}

let groupingBusy = false;

function normalizeGroupingCropRegion(value, fallback = 'top') {
  return ['top', 'bottom', 'both'].includes(value) ? value : fallback;
}

function normalizeFallbackGroupingCropRegion(value, cropRegion) {
  const normalized = ['top', 'bottom', 'both'].includes(value) ? value : null;
  if (!normalized || normalized === cropRegion) return null;
  return normalized;
}

function buildGroupingStateFromGroups(groups, tempFiles, collectionIds = []) {
  return {
    collectionIds: Array.isArray(collectionIds)
      ? collectionIds.map((id) => parseInt(id, 10)).filter(Number.isInteger)
      : [],
    groups: (Array.isArray(groups) ? groups : [])
      .map((group) => {
        const pages = (Array.isArray(group.pageIndices) ? group.pageIndices : [])
          .map((idx) => tempFiles[idx])
          .filter(Boolean);
        return {
          label: group.label || null,
          source: 'ai',
          confidence: group.confidence || null,
          pages
        };
      })
      .filter((group) => group.pages.length >= 2)
  };
}

async function persistSourceGroupingState(importJobsAsync, payload, groups) {
  const sourceImportJobId = parseInt(payload.sourceImportJobId, 10);
  if (!Number.isInteger(sourceImportJobId)) return;

  const groupingState = buildGroupingStateFromGroups(
    groups,
    payload.tempFiles || [],
    payload.collectionIds || []
  );
  await importJobsAsync.updateGroupingState(sourceImportJobId, groupingState);
}

async function tickGroupingJobs() {
  if (groupingBusy) return;
  groupingBusy = true;

  const { importJobsAsync } = require('../database/db');
  let job = null;

  try {
    job = await importJobsAsync.claimNextQueuedGrouping();
    if (!job) return;

    console.log(`[worker] grouping job ${job.id}: starting`);
    const payload = JSON.parse(job.submit_payload || '{}');

    // Promote temp files to S3 here (not in the HTTP handler) so the response
    // is immediate regardless of how many pages are being grouped.
    const { promoteQueuedTempAssets } = require('./temp-assets');
    const durableTempFiles = await promoteQueuedTempAssets(payload.tempFiles || []);
    payload.tempFiles = durableTempFiles;

    const { buildGroupingManifest, resolveGroupingRuntime, submitGroupingBatch } = require('./grouping-batches');
    const { supportsBatchProvider } = require('./transcription-batches');

    const cropRegion = normalizeGroupingCropRegion(payload.cropRegion, 'top');
    const fallbackCropRegion = normalizeFallbackGroupingCropRegion(payload.fallbackCropRegion, cropRegion);
    const runtime = await resolveGroupingRuntime(
      payload.provider, payload.credentialSource, job.user_id
    );

    if (supportsBatchProvider(runtime.provider)) {
      // Batch path: crop, build manifest, submit, mark running
      const manifest = await buildGroupingManifest(payload.tempFiles, { cropRegion });
      if (manifest.requests.length === 0) {
        await importJobsAsync.markDone(job.id, []);
        console.log(`[worker] grouping job ${job.id}: no pages to process after cropping`);
        return;
      }

      const batchResult = await submitGroupingBatch(job, manifest, runtime);
      if (batchResult) {
        await importJobsAsync.markRunningBatch(job.id, {
          batch_remote_id: batchResult.batch_remote_id,
          batch_remote_status: batchResult.batch_remote_status,
          batch_manifest: manifest.requests.map((r) => ({
            customId: r.customId,
            startIndex: r.startIndex,
            batchSize: r.batchSize
          }))
        });
        console.log(`[worker] grouping job ${job.id}: submitted as batch (${manifest.requests.length} requests)`);
        return;
      }
      // If submitGroupingBatch returned null, fall through to synchronous path
    }

    // Synchronous fallback for non-batch providers
    const { runDocumentGrouping } = require('./grouping-llm');
    const runGroupingPass = async (activeCropRegion) => await runDocumentGrouping(
      payload.provider,
      payload.tempFiles,
      payload.credentialSource,
      job.user_id,
      {
        cropRegion: activeCropRegion,
        onProgress: async ({ processedPages, totalPages }) => {
          try {
            await importJobsAsync.updateProgress(job.id, {
              page_count: totalPages,
              pages_rendered: processedPages
            });
          } catch (e) { /* non-fatal */ }
        }
      }
    );

    let groupingResult = await runGroupingPass(cropRegion);
    if (groupingResult.groups.length === 0 && fallbackCropRegion) {
      console.log(`[worker] grouping job ${job.id}: retrying with ${fallbackCropRegion} crop region after empty result`);
      groupingResult = await runGroupingPass(fallbackCropRegion);
    }

    await importJobsAsync.markDone(job.id, groupingResult.groups);
    await persistSourceGroupingState(importJobsAsync, payload, groupingResult.groups);
    console.log(`[worker] grouping job ${job.id}: complete (${groupingResult.groups.length} groups)`);

  } catch (err) {
    console.error('[worker] grouping job failed:', describeError(err));
    if (job) await importJobsAsync.markFailed(job.id, err.message);
  } finally {
    groupingBusy = false;
  }
}

let groupingBatchPollBusy = false;
async function pollRunningGroupingBatches() {
  if (groupingBatchPollBusy) return;
  groupingBatchPollBusy = true;

  try {
    const { importJobsAsync } = require('../database/db');
    const jobs = await importJobsAsync.getRunningGroupingBatches();
    if (jobs.length === 0) return;

    const { resolveGroupingRuntime, parseGroupingBatchResults, pollVertexGroupingBatch } = require('./grouping-batches');
    const { buildGroupsFromAnnotations } = require('./import-workflow');
    const {
      pollOpenAiBatch,
      pollAnthropicBatch,
      pollGeminiBatch,
      pollVertexTranscriptionBatch,
      isVertexBatchRemoteId,
      parseBatchManifest
    } = require('./transcription-batches');
    const { GROUPING_PROMPT } = require('./llm');

    for (const job of jobs) {
      try {
        const payload = JSON.parse(job.submit_payload || '{}');
        const cropRegion = normalizeGroupingCropRegion(payload.cropRegion, 'top');
        const fallbackCropRegion = payload.fallbackTriggered
          ? null
          : normalizeFallbackGroupingCropRegion(payload.fallbackCropRegion, cropRegion);
        const runtime = await resolveGroupingRuntime(
          payload.provider, payload.credentialSource, job.user_id
        );

        const batchRuntime = {
          apiKey: runtime.apiKey,
          model: runtime.modelInstance?.modelId,
          cfg: runtime.cfg
        };
        const batchJob = { ...job, batch_remote_id: job.batch_remote_id };

        let pollResult;
        if (runtime.provider === 'openai') {
          pollResult = await pollOpenAiBatch(batchJob, batchRuntime, GROUPING_PROMPT, job.batch_remote_id);
        } else if (runtime.provider === 'claude') {
          pollResult = await pollAnthropicBatch(batchJob, batchRuntime, GROUPING_PROMPT, job.batch_remote_id);
        } else if (runtime.provider === 'gemini') {
          pollResult = await pollGeminiBatch(batchJob, batchRuntime, GROUPING_PROMPT, job.batch_remote_id);
        } else if (runtime.provider === 'vertex') {
          if (isVertexBatchRemoteId(job.batch_remote_id)) {
            const vertexManifest = parseBatchManifest(job);
            pollResult = await pollVertexGroupingBatch(
              batchJob, { ...batchRuntime, provider: 'vertex' }, vertexManifest
            );
          } else {
            pollResult = await pollGeminiBatch(batchJob, batchRuntime, GROUPING_PROMPT, job.batch_remote_id);
          }
        } else {
          continue;
        }

        await importJobsAsync.updateBatchStatus(job.id, pollResult.remoteStatus);

        if (pollResult.state === 'running') continue;

        if (pollResult.state === 'failed') {
          await importJobsAsync.markFailed(job.id,
            pollResult.error || 'Grouping batch failed at provider');
          console.error(`[worker] grouping batch job ${job.id}: failed`);
          continue;
        }

        // Batch succeeded — parse results and build groups
        // Note: poll functions parse results using transcription extractors,
        // so we extract raw text from the result object for grouping parsing.
        const batchResults = pollResult.pageResults.map((pr) => ({
          customId: pr.customId,
          ok: pr.ok,
          text: pr.text || pr.result?.transcription || pr.result?.text ||
            (pr.result?.paradata ? null : JSON.stringify(pr.result)),
          error: pr.error
        }));

        const annotations = parseGroupingBatchResults(batchResults, parseBatchManifest(job));
        const tempFiles = payload.tempFiles || [];
        const groups = buildGroupsFromAnnotations(annotations, tempFiles);

        if (groups.length === 0 && fallbackCropRegion) {
          const nextPayload = {
            ...payload,
            cropRegion: fallbackCropRegion,
            fallbackTriggered: true
          };
          await importJobsAsync.updatePayload(job.id, nextPayload);

          const { buildGroupingManifest, submitGroupingBatch } = require('./grouping-batches');
          const manifest = await buildGroupingManifest(tempFiles, { cropRegion: fallbackCropRegion });
          if (manifest.requests.length === 0) {
            await importJobsAsync.markDone(job.id, []);
            console.log(`[worker] grouping batch job ${job.id}: no pages to process on ${fallbackCropRegion} fallback`);
            continue;
          }

          const batchResult = await submitGroupingBatch(job, manifest, runtime);
          if (batchResult) {
            await importJobsAsync.markRunningBatch(job.id, {
              batch_remote_id: batchResult.batch_remote_id,
              batch_remote_status: batchResult.batch_remote_status,
              batch_manifest: manifest.requests.map((request) => ({
                customId: request.customId,
                startIndex: request.startIndex,
                batchSize: request.batchSize
              }))
            });
            console.log(`[worker] grouping batch job ${job.id}: retrying with ${fallbackCropRegion} crop region after empty result`);
            continue;
          }
        }

        await importJobsAsync.markDone(job.id, groups);
        await persistSourceGroupingState(importJobsAsync, payload, groups);
        console.log(`[worker] grouping batch job ${job.id}: complete (${groups.length} groups from ${annotations.length} annotations)`);

      } catch (err) {
        if (isTransientError(err)) {
          // Same policy as the transcription/extraction pollers: a network
          // blip must not abandon a provider batch that may be paid and
          // complete. Retry on the next tick. Review finding R6.
          console.warn(`[worker] grouping batch poll transient error for job ${job.id}: ${describeError(err)}`);
          continue;
        }
        console.error(`[worker] grouping batch poll job ${job.id} error:`, describeError(err));
        await importJobsAsync.markFailed(job.id, err.message);
      }
    }
  } catch (err) {
    console.error('[worker] grouping batch poll error:', describeError(err));
  } finally {
    groupingBatchPollBusy = false;
  }
}

module.exports = {
  startWorker,
  __testables: {
    tickGroupingJobs,
    tickImportRenderJobs,
    pollRunningGroupingBatches
  }
};
