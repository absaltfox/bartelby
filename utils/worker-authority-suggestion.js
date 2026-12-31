'use strict';

// Authority suggestion job (docs/knowledge-graph-design.md "Authority
// Suggestion Jobs"; docs/background-jobs.md "Authority suggestion failure
// visibility & retry").
//
// The job decides every candidate pair of a run first, forms clusters from the
// auto-approvable pairs, and only then writes links: each entity is written at
// most once, only while it has no authority, and every write is recorded in
// entity_changes. It used to write each pair's authority onto both entities as
// it went, so an entity paired with differently named partners was relinked
// once per pair and established links were overwritten (intent 261230
// "authority link flapping", FR1-FR3, FR6). Each cluster is written in one
// transaction retried whole on transient errors (review R-06), other writes
// are retried on their own, and progress is saved so a long run is visible
// and a retry carries its predecessor's work counts (FR9, review R-02).

const { buildEntityText } = require('./entity-embedding');
const {
  buildCandidatePairs,
  buildGenericTermMatcher,
  cosineSimilarity,
  decideAuthorityLinkAction
} = require('./authority-suggestion-pipeline');
const {
  buildClusters,
  chooseClusterTarget,
  namesCompatible,
  normalizedAuthorityKey,
  pickSurvivor
} = require('./authority-clustering');
const { isTransientError, sleep } = require('./worker-runtime');

let isBusy = false;

// FR9.1: up to 5 attempts per write with 1s, 2s, 4s, 8s backoff; the cap
// matches the IIIF sync's five transient requeues (utils/worker-iiif.js).
const TRANSIENT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];
// FR9.2: progress and heartbeat every 25 clusters and at the end.
const PROGRESS_EVERY_CLUSTERS = 25;
// FR9.2, FR9.4: and every 100 suggest-only pairs, so a long suggest-only
// phase shows a heartbeat and stops soon after a force-fail (review R-04).
const PROGRESS_EVERY_SUGGEST_ONLY_PAIRS = 100;
// FR9.3: work counters a retried job carries over from the failed one.
const CARRIED_COUNTERS = [
  'links',
  'suggestions',
  'authoritiesCreated',
  'conflictingClusters',
  'skippedLinks'
];
// FR1.4: counts that describe the data set rather than work done. Each pass
// recomputes them from current data, so a retry must not add them to its
// predecessor's (review R-02).
const DATA_SET_COUNTERS = [
  'splitComponents',
  'unlinkedBySplit',
  'droppedSuggestOnlyPairs',
  'skippedGeneric'
];
const LOG_ID_LIMIT = 10;

// Thrown when the job row is no longer `running` (an admin force-failed it),
// so the run stops instead of writing on behalf of a failed job (FR9.4).
class JobNoLongerRunningError extends Error {
  constructor(jobId) {
    super(`Job #${jobId} is no longer running.`);
    this.name = 'JobNoLongerRunningError';
  }
}

async function withTransientRetry(fn) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (attempt > TRANSIENT_RETRY_DELAYS_MS.length || !isTransientError(err)) throw err;
      console.warn(`[authority-suggestion-worker] transient error (attempt ${attempt}), retrying: ${err.message}`);
      await sleep(TRANSIENT_RETRY_DELAYS_MS[attempt - 1]);
    }
  }
}

function makeLogger(jobId, authoritySuggestionJobsAsync) {
  return async function logLine(message) {
    const line = `[${new Date().toISOString()}] ${message}\n`;
    await withTransientRetry(() => authoritySuggestionJobsAsync.appendLog(jobId, line));
  };
}

/**
 * Build the embed function from @huggingface/transformers (v3+).
 * Returns async (texts: string[]) => number[][]
 *
 * Memory note: each call processes texts in chunks of EMBED_CHUNK_SIZE so that
 * peak memory stays bounded regardless of scope size. Worker nodes have OOM'd
 * on full-corpus runs that embedded ~1k+ entities in a single call.
 */
const EMBED_CHUNK_SIZE = 64;

async function makeEmbedFn() {
  const { pipeline } = require('@huggingface/transformers');
  const embedder = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', {
    dtype: 'q8'
  });
  return async function embed(texts) {
    const out = [];
    for (let i = 0; i < texts.length; i += EMBED_CHUNK_SIZE) {
      const chunk = texts.slice(i, i + EMBED_CHUNK_SIZE);
      const tensor = await embedder(chunk, { pooling: 'mean', normalize: true });
      // v3 returns a single batched Tensor with shape [N, D], not an array.
      // tolist() unflattens that into a JS array of arrays.
      const rows = typeof tensor.tolist === 'function'
        ? tensor.tolist()
        : Array.from(tensor).map((r) => Array.from(r.data || r));
      for (const row of rows) out.push(row);
    }
    return out;
  };
}

/**
 * Load all entities in scope, enriched with their aliases and first approved citation passage.
 * Scoped to a collection when collectionId is non-null; otherwise full corpus.
 */
async function loadEntitiesInScope(collectionId, db) {
  let rows;
  if (collectionId != null) {
    rows = await db.allAsync(`
      SELECT DISTINCT e.*
      FROM entities e
      INNER JOIN citations c ON c.entity_id = e.id
      INNER JOIN document_collections dc ON dc.document_id = c.document_id
      WHERE dc.collection_id = ?
    `, [collectionId]);
  } else {
    rows = await db.entitiesAsync.getAll(100000, 0);
  }

  const enriched = await Promise.all(rows.map(async (entity) => {
    const aliases = await db.entityAliasesAsync.getByEntityId(entity.id);
    const aliasTexts = aliases.map(a => a.alias).filter(Boolean);
    const firstCitation = await db.getAsync(`
      SELECT passage_text FROM citations
      WHERE entity_id = ? AND approval_status = 'approved'
      ORDER BY id ASC LIMIT 1
    `, [entity.id]);
    return {
      ...entity,
      aliases: aliasTexts,
      citationPassage: firstCitation ? firstCitation.passage_text : null
    };
  }));
  return enriched;
}

function parseProgress(value) {
  if (!value) return {};
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

// A retried job's row starts with the failed job's progress (FR9.3).
function initialProgress(job) {
  const carried = parseProgress(job.progress_json);
  const progress = { clustersPlanned: 0, clustersWritten: 0 };
  for (const key of CARRIED_COUNTERS) progress[key] = Number(carried[key]) || 0;
  for (const key of DATA_SET_COUNTERS) progress[key] = 0;
  return progress;
}

function idList(ids) {
  const shown = ids.slice(0, LOG_ID_LIMIT).map((id) => `#${id}`).join(', ');
  return ids.length > LOG_ID_LIMIT ? `${shown} and ${ids.length - LOG_ID_LIMIT} more` : shown;
}

function linkedAuthorityId(entity) {
  const id = Number(entity.authority_id);
  // A stored 0 is not a link (NFR3); the repair action clears it (FR10.5).
  return entity.authority_id != null && Number.isInteger(id) && id > 0 ? id : null;
}

async function runJob(job, db, logLine, progress) {
  const jobs = db.authoritySuggestionJobsAsync;

  async function saveProgress() {
    const result = await withTransientRetry(() => jobs.updateProgress(job.id, progress));
    if (result && result.changes === 0) throw new JobNoLongerRunningError(job.id);
  }

  async function finish(entityCount, candidateCount) {
    await saveProgress();
    const result = await withTransientRetry(() => jobs.markDone(job.id, {
      entityCount,
      candidateCount,
      suggestionCount: progress.suggestions,
      autoApprovedCount: progress.links,
      progress
    }));
    if (result && result.changes === 0) throw new JobNoLongerRunningError(job.id);
  }

  const entities = await withTransientRetry(() => loadEntitiesInScope(job.collection_id, db));
  await logLine(`Loaded ${entities.length} entities.`);

  const pairs = buildCandidatePairs(entities, job.fuzzy_threshold);
  await logLine(`Fuzzy pre-filter produced ${pairs.length} candidate pairs.`);
  if (pairs.length === 0) {
    await finish(entities.length, 0);
    return;
  }

  const embedFn = await makeEmbedFn();
  const activeGenericTerms = db.authorityGenericTermsAsync && db.authorityGenericTermsAsync.listActive
    ? await withTransientRetry(() => db.authorityGenericTermsAsync.listActive())
    : [];
  const isGenericAuthorityName = buildGenericTermMatcher(activeGenericTerms);
  if (activeGenericTerms.length) {
    await logLine(`Loaded ${activeGenericTerms.length} active generic authority term(s).`);
  }

  const entityMap = new Map();
  for (const p of pairs) {
    if (!entityMap.has(p.entityA.id)) entityMap.set(p.entityA.id, p.entityA);
    if (!entityMap.has(p.entityB.id)) entityMap.set(p.entityB.id, p.entityB);
  }
  const uniqueEntities = [...entityMap.values()];
  const texts = uniqueEntities.map(e => buildEntityText(e, e.aliases || [], e.citationPassage || null));
  await logLine(`Embedding ${uniqueEntities.length} unique entities...`);
  const rawEmbeddings = await embedFn(texts);
  const embeddingById = new Map();
  for (let i = 0; i < uniqueEntities.length; i++) {
    embeddingById.set(uniqueEntities[i].id, rawEmbeddings[i]);
  }

  // Phase 1 (FR1.1): decide every pair before writing anything. An
  // auto-approvable pair is an edge only when its names are compatible
  // (FR4.1; for an exact pair that means no honorific mismatch, FR4.4); every
  // other pair at or above the pending threshold is suggest-only (FR4.3).
  const edges = [];
  const suggestOnly = [];
  for (const pair of pairs) {
    const similarity = cosineSimilarity(embeddingById.get(pair.entityA.id), embeddingById.get(pair.entityB.id));
    const decision = decideAuthorityLinkAction(pair, similarity, {
      pendingThreshold: job.pending_threshold,
      autoApproveThreshold: job.auto_approve_threshold
    }, isGenericAuthorityName);
    if (decision.action === 'discard') continue;
    if (decision.action === 'skip_generic') {
      progress.skippedGeneric += 1;
      continue;
    }
    const autoApprovable = decision.action === 'auto_approve_exact' || decision.action === 'auto_approve_embedding';
    const method = decision.action === 'auto_approve_exact' ? 'exact' : 'embedding';
    const candidate = { entityA: pair.entityA, entityB: pair.entityB, method, similarity };
    if (autoApprovable && namesCompatible(pair.entityA.canonical_name, pair.entityB.canonical_name, pair.entityA.entity_type)) {
      edges.push(candidate);
    } else {
      suggestOnly.push(candidate);
    }
  }
  await logLine(`Decided pairs: ${edges.length} auto-approvable, ${suggestOnly.length} suggest-only, ${progress.skippedGeneric} skipped as generic so far.`);

  // Phase 2 (FR1.1, FR4.2): clusters, split where names are incompatible.
  const plan = buildClusters({ edges, suggestOnly });
  progress.clustersPlanned = plan.clusters.length;
  progress.clustersWritten = 0;
  // Assigned, not added: these describe this pass's data (review R-02).
  progress.splitComponents = plan.splitComponentCount;
  progress.unlinkedBySplit = plan.unlinkedBySplitCount;
  await logLine(`Planned ${plan.clusters.length} cluster(s); split ${plan.splitComponentCount} component(s), leaving ${plan.unlinkedBySplitCount} entit(ies) unlinked by a split.`);
  for (const split of plan.splits) {
    await logLine(`Split component of ${split.memberIds.length} entities (${idList(split.memberIds)}): names not all compatible; ${split.unlinkedIds.length} left unlinked.`);
  }

  // Phase 3 (FR3.1-FR3.3): one authority lookup per run, keyed by the
  // normalizeForMatching name; duplicates go to the repair action (FR3.2).
  const types = [...new Set([...entityMap.values()].map((e) => e.entity_type))];
  const authorities = await withTransientRetry(() => db.authoritiesAsync.listByTypesWithMemberCounts(types));
  const byNormalizedName = new Map();
  for (const a of authorities) {
    const key = normalizedAuthorityKey(a.authority_type, a.canonical_name);
    if (!byNormalizedName.has(key)) byNormalizedName.set(key, []);
    byNormalizedName.get(key).push(a);
  }
  const duplicateGroups = [...byNormalizedName.values()].filter((group) => group.length > 1);
  if (duplicateGroups.length) {
    const sample = duplicateGroups.slice(0, LOG_ID_LIMIT)
      .map((group) => `"${group[0].canonical_name}" (${idList(group.map((a) => a.id))})`).join('; ');
    await logLine(`${duplicateGroups.length} normalized name(s) are shared by several authorities; using the survivor rule. Run the authority repair to merge them. ${sample}`);
  }

  const linkedByEntity = new Map();
  for (const entity of entityMap.values()) {
    const id = linkedAuthorityId(entity);
    if (id) linkedByEntity.set(entity.id, id);
  }

  function noteLink(entityId, authorityId) {
    linkedByEntity.set(entityId, authorityId);
    for (const group of byNormalizedName.values()) {
      const a = group.find((row) => Number(row.id) === authorityId);
      if (a) { a.member_count = Number(a.member_count || 0) + 1; return; }
    }
  }

  // One suggestion write with no retry of its own, so it can run inside a
  // cluster's transaction, whose retry wraps the whole cluster (review R-06).
  async function writeSuggestion(entityId, authorityId, confidence) {
    const id = await db.authorityLinkSuggestionsAsync.createIfMissing({
      entity_id: entityId,
      suggested_authority_id: authorityId,
      confidence,
      match_method: 'embedding'
    });
    return !!id;
  }

  // Phase 5's suggestion write, retried on its own (FR9.1).
  async function suggest(entityId, authorityId, confidence) {
    const created = await withTransientRetry(() => writeSuggestion(entityId, authorityId, confidence));
    if (created) progress.suggestions += 1;
    return created;
  }

  function memberConfidence(cluster, memberId) {
    return Math.max(0, ...cluster.edges
      .filter((e) => e.entityA.id === memberId || e.entityB.id === memberId)
      .map((e) => e.similarity));
  }

  // Review R-06: all of one cluster's writes, run inside one transaction so a
  // cluster is never left half linked (FR1.3), and fewer round trips per link
  // (NFR7). It reads the run's in-memory state but changes none of it: the
  // caller applies the returned outcome only after the commit, so an attempt
  // that is rolled back and retried counts nothing twice.
  async function writeCluster(cluster) {
    const outcome = {
      authorityId: null,
      created: null,
      links: [],
      linkedElsewhere: new Map(),
      suggestions: 0,
      skippedLinks: 0,
      conflict: false,
      logs: []
    };
    const isLinked = (id) => linkedByEntity.has(id) || outcome.linkedElsewhere.has(id) || outcome.links.includes(id);

    // FR2.3: each unlinked member gets one suggestion per authority.
    async function suggestTo(members, authorityIds) {
      for (const member of members) {
        if (isLinked(member.id)) continue;
        const confidence = memberConfidence(cluster, member.id);
        for (const authorityId of authorityIds) {
          if (await writeSuggestion(member.id, authorityId, confidence)) outcome.suggestions += 1;
        }
      }
    }

    const target = chooseClusterTarget(cluster, { linkedAuthorityByEntity: linkedByEntity, authoritiesByNormalizedName: byNormalizedName });
    const memberIds = cluster.members.map((m) => m.id);

    if (target.kind === 'conflict') {
      // FR2.3: link nobody; each unlinked member gets one suggestion per authority.
      outcome.conflict = true;
      outcome.logs.push(`Conflicting cluster (${idList(memberIds)}) is linked to authorities ${idList(target.authorityIds)}; linked none, suggested each to its unlinked member(s).`);
      await suggestTo(cluster.members, target.authorityIds);
      return outcome;
    }

    let authorityId = target.authorityId;
    if (target.kind === 'create') {
      // FR3.4: an authority is created only for a cluster the job links.
      authorityId = Number(await db.authoritiesAsync.create({
        authority_type: target.authorityType,
        canonical_name: target.canonicalName,
        description: null,
        properties: {}
      }));
      outcome.created = { id: authorityId, authority_type: target.authorityType, canonical_name: target.canonicalName };
    }
    outcome.authorityId = authorityId;

    const matchMethod = cluster.edges.some((e) => e.method === 'embedding') ? 'embedding cluster' : 'exact name';
    for (let i = 0; i < cluster.members.length; i += 1) {
      const member = cluster.members[i];
      if (isLinked(member.id)) continue; // FR2.2: never write a linked member
      const linked = await db.entitiesAsync.linkAuthorityIfUnset(member.id, authorityId, {
        jobId: job.id,
        matchMethod,
        inTransaction: true
      });
      if (linked) {
        outcome.links.push(member.id);
        continue;
      }
      // Review R-03: the guarded write found the member already linked, so
      // someone linked it after this run read the cluster's links. Re-read
      // it: on another authority the cluster now spans two authorities and
      // is conflicting from here on (FR2.2, FR2.3), and it is counted and
      // logged (FR1.4).
      const row = await db.getAsync('SELECT authority_id FROM entities WHERE id = ?', [member.id]);
      const current = row ? linkedAuthorityId(row) : null;
      if (current === authorityId) {
        outcome.linkedElsewhere.set(member.id, current);
        continue;
      }
      outcome.skippedLinks += 1;
      if (!current) {
        outcome.logs.push(`Entity #${member.id} could not be linked and has no authority now; skipped.`);
        continue;
      }
      outcome.linkedElsewhere.set(member.id, current);
      outcome.conflict = true;
      outcome.logs.push(`Entity #${member.id} was linked by someone else while the job ran (authority #${current}, cluster target #${authorityId}); cluster (${idList(memberIds)}) treated as conflicting, no further links, suggested both authorities to its remaining unlinked member(s).`);
      await suggestTo(cluster.members.slice(i + 1), [authorityId, current]);
      break;
    }
    return outcome;
  }

  // Phase 4 (FR1.2, FR2): one target per cluster; only NULL links are filled.
  // Each cluster is one transaction, and the transient retry wraps the whole
  // cluster (FR9.1, review R-06).
  for (const cluster of plan.clusters) {
    const outcome = await withTransientRetry(() => db.withTransactionAsync(() => writeCluster(cluster)));

    if (outcome.created) {
      progress.authoritiesCreated += 1;
      const key = normalizedAuthorityKey(outcome.created.authority_type, outcome.created.canonical_name);
      if (!byNormalizedName.has(key)) byNormalizedName.set(key, []);
      byNormalizedName.get(key).push({ ...outcome.created, member_count: 0 });
    }
    for (const entityId of outcome.links) {
      progress.links += 1;
      noteLink(entityId, outcome.authorityId);
    }
    for (const [entityId, authorityId] of outcome.linkedElsewhere) {
      if (authorityId === outcome.authorityId) noteLink(entityId, authorityId);
      else linkedByEntity.set(entityId, authorityId);
    }
    progress.suggestions += outcome.suggestions;
    progress.skippedLinks += outcome.skippedLinks;
    if (outcome.conflict) progress.conflictingClusters += 1;
    for (const line of outcome.logs) await logLine(line);

    progress.clustersWritten += 1;
    if (progress.clustersWritten % PROGRESS_EVERY_CLUSTERS === 0) await saveProgress();
  }
  await logLine(`Clusters written: ${progress.clustersWritten}; links so far ${progress.links}; conflicting clusters so far ${progress.conflictingClusters}.`);

  // Phase 5 (FR4.3, FR3.4): suggest-only pairs point an unlinked entity at an
  // authority that already exists for its partner, or by normalized name;
  // with none, the pair produces nothing and is counted (FR1.4).
  function existingAuthorityFor(entity) {
    const linked = linkedByEntity.get(entity.id);
    if (linked) return linked;
    const survivor = pickSurvivor(byNormalizedName.get(normalizedAuthorityKey(entity.entity_type, entity.canonical_name)) || []);
    return survivor ? Number(survivor.id) : null;
  }

  let suggestOnlySuggested = 0;
  let suggestOnlyPairsDone = 0;
  for (const pair of plan.suggestOnly) {
    if (suggestOnlyPairsDone > 0 && suggestOnlyPairsDone % PROGRESS_EVERY_SUGGEST_ONLY_PAIRS === 0) {
      await saveProgress();
    }
    suggestOnlyPairsDone += 1;
    let handled = linkedByEntity.has(pair.entityA.id) && linkedByEntity.has(pair.entityB.id);
    for (const [entity, partner] of [[pair.entityA, pair.entityB], [pair.entityB, pair.entityA]]) {
      if (linkedByEntity.has(entity.id)) continue;
      const authorityId = existingAuthorityFor(partner) || existingAuthorityFor(entity);
      if (!authorityId) continue;
      handled = true;
      if (await suggest(entity.id, authorityId, pair.similarity)) suggestOnlySuggested += 1;
    }
    if (!handled) progress.droppedSuggestOnlyPairs += 1;
  }
  await logLine(`Suggest-only pairs: ${suggestOnlySuggested} suggestion(s) written; ${progress.droppedSuggestOnlyPairs} pair(s) dropped for want of an authority (total).`);

  await logLine(`Done. Links: ${progress.links}, suggestions: ${progress.suggestions}, authorities created: ${progress.authoritiesCreated}, conflicting clusters: ${progress.conflictingClusters}, links skipped mid-run: ${progress.skippedLinks}, split components: ${progress.splitComponents}, skipped as generic: ${progress.skippedGeneric}.`);
  await finish(entities.length, pairs.length);
}

// FR9.5: the error line is written in its own try/catch so a failing log
// write (often the same outage) cannot leave the job running; markFailed goes
// through the transient retry.
async function failJob(job, db, logLine, progress, err) {
  const jobs = db.authoritySuggestionJobsAsync;
  if (err instanceof JobNoLongerRunningError) {
    try {
      await logLine('Job was marked failed while it ran; stopped without recording it as done.');
    } catch (logErr) {
      console.error(`[authority-suggestion-worker] job ${job.id}: could not write log line: ${logErr.message}`);
    }
    return;
  }
  try {
    await logLine(`ERROR: ${err.message}`);
  } catch (logErr) {
    console.error(`[authority-suggestion-worker] job ${job.id}: could not write error log line: ${logErr.message}`);
  }
  try {
    // Saved before markFailed so a retry carries these counts (FR9.3).
    await withTransientRetry(() => jobs.updateProgress(job.id, progress));
  } catch (progressErr) {
    console.error(`[authority-suggestion-worker] job ${job.id}: could not save progress: ${progressErr.message}`);
  }
  try {
    await withTransientRetry(() => jobs.markFailed(job.id, err.message));
  } catch (markErr) {
    // Left running; stale-job recovery in initializeSchema() marks it failed
    // on the next restart (docs/background-jobs.md).
    console.error(`[authority-suggestion-worker] job ${job.id}: could not mark failed: ${markErr.message}`);
  }
}

async function runAuthoritySuggestionWorkerCycle() {
  if (isBusy) return;
  isBusy = true;

  try {
    const db = require('../database/db');
    const jobs = db.authoritySuggestionJobsAsync;

    const job = await jobs.claimNextQueued();
    if (!job) return;

    const logLine = makeLogger(job.id, jobs);
    const progress = initialProgress(job);

    try {
      await logLine(`Authority suggestion job #${job.id} started. Scope: ${job.collection_id != null ? `collection #${job.collection_id}` : 'full corpus'}.`);
      await runJob(job, db, logLine, progress);
    } catch (err) {
      await failJob(job, db, logLine, progress, err);
    }
  } finally {
    isBusy = false;
  }
}

module.exports = { runAuthoritySuggestionWorkerCycle };
module.exports.__testables = { makeEmbedFn, withTransientRetry, TRANSIENT_RETRY_DELAYS_MS };
