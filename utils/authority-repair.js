'use strict';

// Admin repair for the damage authority link flapping left behind (intent
// 261230 FR10). Four kinds, each idempotent:
//   1. merge authorities of the same type whose normalizeForMatching names are
//      equal into the FR3.3 survivor, through the existing merge path (FR10.2),
//      recording each moved entity in entity_changes (review R-05);
//   2. delete an authority only when nothing references it and it carries no
//      description, properties or external identifier; anything else is kept
//      and listed (FR10.3);
//   3. relabel reviewer-less `rejected` suggestions as `superseded` (FR10.4);
//   4. clear authority_id = 0 to NULL (FR10.5).
// planRepair() is the dry-run preview and writes nothing. applyRepair()
// re-plans from current data and runs each kind in its own transaction (each
// merge group in its own), so an apply interrupted by a restart is finished by
// applying again (FR10.6). The apply holds the `authority_repair_lease`
// settings row so no suggestion job is created or claimed meanwhile, and
// refuses while one is queued or running (review R-01, R-07; FR10.1, NFR3).
// Corpus mutations need an explicit admin trigger
// (docs/development-principles.md); the route is an admin-only, CSRF-checked,
// audited POST.

const { normalizedAuthorityKey, pickSurvivor } = require('./authority-clustering');

const SAMPLE_LIMIT = 20;
// The only references to authorities(id) in the schema (database/db.js v59:
// entities.authority_id and authority_link_suggestions.suggested_authority_id).
// Any other referencing table found at run time stops every delete (FR10.3).
const KNOWN_REFERENCING_TABLES = new Set(['entities', 'authority_link_suggestions']);

function getDb() {
  return require('../database/db');
}

function isBlank(value) {
  return value == null || String(value).trim() === '';
}

function isEmptyProperties(value) {
  return value == null || ['', '{}'].includes(String(value).trim());
}

function keepReasons(authority) {
  const reasons = [];
  if (!isBlank(authority.description)) reasons.push('has a description');
  if (!isEmptyProperties(authority.properties)) reasons.push('has properties');
  if (!isBlank(authority.external_source) || !isBlank(authority.external_key)) reasons.push('has an external identifier');
  return reasons;
}

async function findUnknownReferencingTables(db) {
  const rows = await db.allAsync(`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'table' AND sql LIKE '%REFERENCES authorities%'
  `);
  return rows.map((row) => row.name).filter((name) => !KNOWN_REFERENCING_TABLES.has(name)).sort();
}

async function computeRepair() {
  const db = getDb();
  const authorities = await db.allAsync(`
    SELECT
      a.id, a.authority_type, a.canonical_name, a.description, a.properties,
      a.external_source, a.external_key,
      (SELECT COUNT(*) FROM entities e WHERE e.authority_id = a.id) AS member_count,
      (SELECT COUNT(*) FROM authority_link_suggestions s WHERE s.suggested_authority_id = a.id) AS suggestion_count
    FROM authorities a
    ORDER BY a.id
  `);
  for (const a of authorities) {
    a.id = Number(a.id);
    a.member_count = Number(a.member_count || 0);
    a.suggestion_count = Number(a.suggestion_count || 0);
  }

  // Kind 1: normalized duplicates and their survivors.
  const byKey = new Map();
  for (const a of authorities) {
    const key = normalizedAuthorityKey(a.authority_type, a.canonical_name);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(a);
  }
  const mergeGroups = [];
  const mergedAway = new Set();
  const groupTotals = new Map();
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    const survivor = pickSurvivor(group);
    const merged = group.filter((a) => a.id !== survivor.id).sort((x, y) => x.id - y.id);
    merged.forEach((a) => mergedAway.add(a.id));
    groupTotals.set(survivor.id, {
      members: group.reduce((n, a) => n + a.member_count, 0),
      suggestions: group.reduce((n, a) => n + a.suggestion_count, 0)
    });
    mergeGroups.push({ authorityType: survivor.authority_type, survivor, merged });
  }
  mergeGroups.sort((x, y) => x.survivor.id - y.survivor.id);

  // Kind 2: unused authorities, judged on the state after the merges, so a
  // second apply finds nothing new to delete (FR10.6).
  const unknownTables = await findUnknownReferencingTables(db);
  const deletable = [];
  const kept = [];
  for (const a of authorities) {
    if (mergedAway.has(a.id)) continue;
    const totals = groupTotals.get(a.id) || { members: a.member_count, suggestions: a.suggestion_count };
    if (totals.members > 0 || totals.suggestions > 0) continue;
    const reasons = keepReasons(a);
    if (unknownTables.length) reasons.push(`referenced by ${unknownTables.join(', ')}`);
    if (reasons.length) kept.push({ ...a, reasons });
    else deletable.push(a);
  }

  // Kind 3 and 4.
  const rejectedWithoutReviewer = await db.allAsync(`
    SELECT als.id, e.canonical_name AS entity_name, a.canonical_name AS authority_name
    FROM authority_link_suggestions als
    INNER JOIN entities e ON e.id = als.entity_id
    INNER JOIN authorities a ON a.id = als.suggested_authority_id
    WHERE als.status = 'rejected' AND als.reviewed_by_user_id IS NULL
    ORDER BY als.id
  `);
  const zeroLinks = await db.allAsync(`
    SELECT id, canonical_name FROM entities WHERE authority_id = 0 ORDER BY id
  `);

  return { mergeGroups, deletable, kept, unknownTables, rejectedWithoutReviewer, zeroLinks };
}

/**
 * Dry-run preview (FR10.1): counts and up to 20 samples per kind. Writes nothing.
 */
async function planRepair() {
  const data = await computeRepair();
  const mergedAuthorityCount = data.mergeGroups.reduce((n, g) => n + g.merged.length, 0);
  return {
    counts: {
      mergeGroups: data.mergeGroups.length,
      mergedAuthorities: mergedAuthorityCount,
      deletableAuthorities: data.deletable.length,
      keptAuthorities: data.kept.length,
      rejectedWithoutReviewer: data.rejectedWithoutReviewer.length,
      zeroLinks: data.zeroLinks.length
    },
    samples: {
      mergeGroups: data.mergeGroups.slice(0, SAMPLE_LIMIT),
      deletable: data.deletable.slice(0, SAMPLE_LIMIT),
      kept: data.kept.slice(0, SAMPLE_LIMIT),
      rejectedWithoutReviewer: data.rejectedWithoutReviewer.slice(0, SAMPLE_LIMIT),
      zeroLinks: data.zeroLinks.slice(0, SAMPLE_LIMIT)
    },
    unknownTables: data.unknownTables,
    hasWork: mergedAuthorityCount + data.deletable.length + data.rejectedWithoutReviewer.length + data.zeroLinks.length > 0
  };
}

// Thrown when the apply cannot start; `reason` is 'lease_held' (another apply
// holds the lease) or 'job_active' (a suggestion job is queued or running).
class RepairUnavailableError extends Error {
  constructor(reason, message, details = {}) {
    super(message);
    this.name = 'RepairUnavailableError';
    this.reason = reason;
    Object.assign(this, details);
  }
}

// Review R-08: a job stuck in `running` (a crashed worker) blocks the repair
// until stale-job recovery at the next restart, so the refusal names the job,
// shows its last heartbeat and points to force-fail on the Jobs page
// (docs/background-jobs.md "Authority suggestion failure visibility & retry";
// FR9.2, FR10.1). Shared by the preview notice and the refused POST.
const JOBS_PAGE_PATH = '/admin/jobs';

function describeBlockingJob(job) {
  const id = Number(job.id);
  const state = job.status === 'running'
    ? `running; ${job.heartbeat_at ? `last heartbeat ${job.heartbeat_at} UTC` : 'no heartbeat yet'}`
    : 'queued; no heartbeat yet';
  const advice = job.status === 'running'
    ? `If its heartbeat has stopped advancing, force-fail it on the Jobs page (${JOBS_PAGE_PATH}), then apply the repair.`
    : `It starts when the worker is free; if it then stops progressing, force-fail it on the Jobs page (${JOBS_PAGE_PATH}).`;
  return {
    id,
    status: job.status,
    stateText: state,
    adviceText: advice,
    message: `The repair is unavailable until the authority suggestion job #${id} finishes (${state}). ${advice}`
  };
}

// Renew the lease every this many merge groups, well inside its 15-minute
// staleness window even on a slow Turso connection.
const LEASE_RENEW_EVERY_GROUPS = 25;

/**
 * Applies the repair from a fresh plan. Returns the counts it changed.
 * `userId` is the admin who applied it, recorded on each moved link.
 *
 * Review R-07: holds the `authority_repair_lease` settings row for the whole
 * apply, so no suggestion job can be created or claimed while it merges and
 * deletes authorities (database/models/jobs.js). The lease is taken first and
 * the active-job check runs inside it, so a job queued just before the lease
 * is still seen (review R-01) and none can be queued after it. Released in a
 * `finally`, so a failed apply frees it; a crashed process leaves a lease that
 * goes stale after 15 minutes. Throws RepairUnavailableError when another
 * apply holds the lease or a job is active (FR10.1, NFR3).
 */
async function applyRepair({ userId = null } = {}) {
  const jobs = getDb().authoritySuggestionJobsAsync;
  const lease = { token: await jobs.takeRepairLease() };
  if (!lease.token) {
    throw new RepairUnavailableError(
      'lease_held',
      'Another authority repair is being applied. Try again when it finishes.',
      { leaseStartedAt: await jobs.getLiveRepairLease() }
    );
  }
  try {
    const activeJob = await jobs.getAnyPendingOrRunning();
    if (activeJob) {
      const blocking = describeBlockingJob(activeJob);
      throw new RepairUnavailableError('job_active', blocking.message, { blockingJob: blocking });
    }
    return await applyRepairUnderLease({ userId, lease });
  } finally {
    await jobs.releaseRepairLease(lease.token);
  }
}

async function renewLease(lease) {
  const jobs = getDb().authoritySuggestionJobsAsync;
  const renewed = await jobs.renewRepairLease(lease.token);
  if (!renewed) {
    // The lease went stale and was taken over, so jobs may run again; stop
    // rather than merge or delete under them. Applying again finishes the
    // rest (FR10.6).
    throw new Error('The authority repair lost its lease; apply the repair again to finish it.');
  }
  lease.token = renewed;
}

async function applyRepairUnderLease({ userId, lease }) {
  const db = getDb();
  const curationActions = require('./knowledge-curation-actions');
  const data = await computeRepair();
  const result = {
    mergeGroups: 0,
    mergedAuthorities: 0,
    deletedAuthorities: 0,
    keptAuthorities: data.kept.length,
    relabeledSuggestions: 0,
    clearedZeroLinks: 0,
    mergeErrors: []
  };

  // FR10.2: the authority merge path (validated, transactional per group).
  // That path moves members by a bulk UPDATE and records nothing per entity,
  // so the repair reads the merged authorities' members first and writes one
  // entity_changes row per moved link in the same transaction (review R-05,
  // FR6.1; docs/development-principles.md "Keep Evidence Traceable").
  for (const [groupIndex, group] of data.mergeGroups.entries()) {
    if (groupIndex > 0 && groupIndex % LEASE_RENEW_EVERY_GROUPS === 0) await renewLease(lease);
    const mergeResult = await db.withTransactionAsync(async () => {
      const moved = [];
      for (const a of group.merged) {
        const members = await db.allAsync('SELECT id FROM entities WHERE authority_id = ? ORDER BY id', [a.id]);
        for (const member of members) moved.push({ entityId: Number(member.id), from: a });
      }
      const res = await curationActions.mergeAuthorities({
        ids: [group.survivor.id, ...group.merged.map((a) => a.id)],
        targetAuthorityId: group.survivor.id
      });
      if (!res.ok) return res;
      for (const { entityId, from } of moved) {
        await db.runAsync(`
          INSERT INTO entity_changes (entity_id, field, old_value, new_value, changed_by_user_id, change_note)
          VALUES (?, 'authority_id', ?, ?, ?, ?)
        `, [
          entityId,
          String(from.id),
          String(group.survivor.id),
          userId,
          `authority repair: merged authority #${from.id} "${from.canonical_name}" into #${group.survivor.id}`
        ]);
      }
      return res;
    });
    if (!mergeResult.ok) {
      result.mergeErrors.push({ survivorId: group.survivor.id, error: mergeResult.error });
      continue;
    }
    result.mergeGroups += 1;
    result.mergedAuthorities += mergeResult.mergeIds.length;
  }

  // FR10.3: the delete re-checks every condition in SQL, so an authority that
  // gained a reference since the plan is kept.
  if (data.deletable.length && !data.unknownTables.length) {
    if (data.mergeGroups.length) await renewLease(lease);
    await db.withTransactionAsync(async () => {
      for (const a of data.deletable) {
        const res = await db.runAsync(`
          DELETE FROM authorities
          WHERE id = ?
            AND NOT EXISTS (SELECT 1 FROM entities WHERE authority_id = ?)
            AND NOT EXISTS (SELECT 1 FROM authority_link_suggestions WHERE suggested_authority_id = ?)
            AND COALESCE(TRIM(description), '') = ''
            AND (properties IS NULL OR TRIM(properties) IN ('', '{}'))
            AND COALESCE(TRIM(external_source), '') = ''
            AND COALESCE(TRIM(external_key), '') = ''
        `, [a.id, a.id, a.id]);
        result.deletedAuthorities += Number(res?.changes || 0);
      }
    });
  }

  // FR10.4.
  await db.withTransactionAsync(async () => {
    const res = await db.runAsync(`
      UPDATE authority_link_suggestions
      SET status = 'superseded'
      WHERE status = 'rejected' AND reviewed_by_user_id IS NULL
    `);
    result.relabeledSuggestions = Number(res?.changes || 0);
  });

  // FR10.5: a stored 0 is not a link (NFR3).
  await db.withTransactionAsync(async () => {
    const res = await db.runAsync('UPDATE entities SET authority_id = NULL WHERE authority_id = 0');
    result.clearedZeroLinks = Number(res?.changes || 0);
  });

  return result;
}

module.exports = { planRepair, applyRepair, describeBlockingJob, RepairUnavailableError, SAMPLE_LIMIT, JOBS_PAGE_PATH };
