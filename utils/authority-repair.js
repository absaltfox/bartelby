'use strict';

// Admin repair for the damage authority link flapping left behind (intent
// 261230 FR10). Four kinds, each idempotent:
//   1. merge authorities of the same type whose normalizeForMatching names are
//      equal into the FR3.3 survivor, through the existing merge path (FR10.2),
//      recording each moved entity in entity_changes (review R-05); a group
//      holding a gendered honorific (male, married or unmarried female) is
//      split by FR4.1a class first (splitByHonorific, incident 2027-01-01,
//      plan Step 44);
//   2. delete an authority only when nothing references it and it carries no
//      description, properties or external identifier; anything else is kept
//      and listed (FR10.3);
//   3. relabel reviewer-less `rejected` suggestions as `superseded` (FR10.4);
//   4. clear authority_id = 0 to NULL (FR10.5).
// planRepair() is the dry-run preview and writes nothing. applyRepair()
// re-plans from current data and runs one transaction per merge group and per
// chunk of 200 deletes or relabels, each retried on a transient error (FR9.1;
// incident 2027-01-01, a Turso 429), so an apply that stops partway keeps what
// committed and is finished by applying again (FR10.6). The apply holds the `authority_repair_lease`
// settings row so no suggestion job is created or claimed meanwhile, and
// refuses while one is queued or running (review R-01, R-07; FR10.1, NFR3).
// Corpus mutations need an explicit admin trigger
// (docs/development-principles.md); the route is an admin-only, CSRF-checked,
// audited POST.

const { classifyHonorific, normalizedAuthorityKey, pickSurvivor } = require('./authority-clustering');
const { normalizeComparable } = require('./entity-resolution');
const { withTransientRetry } = require('./worker-runtime');
const { describeError } = require('./error-detail');
const logger = require('./logger');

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

// FR10.2 with FR4.1a (production incident 2027-01-01, deployment-log.md
// "Repair applied, then undone"): normalizeForMatching strips honorifics, so a
// normalized-name group can hold "Mr. Ward" and "Mrs. Ward", and merging it
// moved 423 links across a male and a female name. Review R-11: whenever a
// group holds any gendered name (male or female), the male names form one
// sub-group and the female names another, and every name with no or a
// neutral honorific ("Ward", "Dr Ward") is left for a curator and counted,
// since it could be a man or a woman; the first fix did this only when both
// classes were present, so {"Mrs. Ward", "Dr Ward", "Ward"} still merged all
// three. A group with no gendered name ("A. D. Pope" / "A.D. Pope", "Dr Pope"
// / "Dr. Pope") merges as before. Review R-12: a couple is `ambiguous` and is
// left for a curator in every group; since review R-18 an inverted name
// ("Ward, Mrs.") takes the class of its title after the comma. Review R-17: the
// class comes from classifyHonorific in utils/authority-clustering.js, the
// same classifier the suggestion job uses. Plan Step 44 (v115 preview, which
// merged "Miss Pope" with "Mrs. Pope" and "Miss McKenzie" with "Mrs.
// McKenzie"): married (Mrs, Mme, Madame) and unmarried (Miss, Mlle)
// female names are two classes, so a group holds up to three gendered
// sub-groups, and a Ms, Madam or (review R-22, plan Step 46) Lady name is
// ambiguous and left for a curator, even beside an identical name.
// The FR3.3 survivor rule then applies inside each sub-group
// (docs/knowledge-graph-design.md "Authority repair").
function splitByHonorific(groups) {
  const mergeable = [];
  const splitGroups = [];
  for (const group of groups) {
    if (group.length < 2) continue;
    const byClass = { male: [], 'female-married': [], 'female-unmarried': [] };
    const untitledOrNeutral = [];
    const ambiguous = [];
    for (const a of group) {
      const honorific = classifyHonorific(a.canonical_name);
      if (honorific === 'ambiguous') ambiguous.push(a);
      else if (byClass[honorific]) byClass[honorific].push(a);
      else untitledOrNeutral.push(a);
    }
    const gendered = Object.values(byClass).filter((list) => list.length > 0);
    const leftForCurator = gendered.length ? untitledOrNeutral : [];
    // Nothing left out and at most one gendered class: the whole group merges.
    if (!ambiguous.length && !leftForCurator.length && gendered.length <= 1) {
      mergeable.push(group);
      continue;
    }
    if (gendered.length) mergeable.push(...gendered);
    else mergeable.push(untitledOrNeutral);
    splitGroups.push({
      authorityType: group[0].authority_type,
      male: byClass.male,
      femaleMarried: byClass['female-married'],
      femaleUnmarried: byClass['female-unmarried'],
      leftForCurator,
      ambiguous
    });
  }
  splitGroups.sort((x, y) => minMemberId(x) - minMemberId(y));
  return { mergeable, splitGroups };
}

// Every gendered name of a split group, in id order (plan Step 44: three
// classes).
function genderedNamesOf(splitGroup) {
  return [...splitGroup.male, ...splitGroup.femaleMarried, ...splitGroup.femaleUnmarried];
}

function minMemberId(splitGroup) {
  return Math.min(...[
    ...genderedNamesOf(splitGroup), ...splitGroup.leftForCurator, ...splitGroup.ambiguous
  ].map((a) => a.id));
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
  const { mergeable, splitGroups } = splitByHonorific(byKey.values());
  const mergeGroups = [];
  const mergedAway = new Set();
  const groupTotals = new Map();
  for (const group of mergeable) {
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

  return { mergeGroups, splitGroups, deletable, kept, unknownTables, rejectedWithoutReviewer, zeroLinks };
}

// Review R-16: the names a split left for a curator (untitled, neutral and
// ambiguous), listed in full rather than sampled so an admin can see which
// duplicates the repair did not resolve. Capped at this many names on the page,
// with the total shown (FR10.1, FR10.2).
const CURATOR_WORK_LIMIT = 500;

// Review R-19: two names left for a curator in one split group are an "exact
// duplicate" when they are the same name written the same way, ignoring only
// case and punctuation ("Brackley" / "Brackley.", two "Mr & Mrs Brackley").
// Every name in a group already shares its normalizeForMatching key, which
// drops titles, so this compares normalizeComparable instead, which keeps
// them; "&" is read as "and" as classifyHonorific does. A curator can merge
// such a set at a glance (FR10.1; docs/knowledge-graph-design.md "Authority
// repair").
function exactNameKey(name) {
  return normalizeComparable(String(name || '').replace(/&/g, ' and '));
}

// The group's curator names with the exact-duplicate marker, sorted so each
// duplicate set sits together at the position of its lowest id, and the
// names in it by id.
function curatorNamesOf(group) {
  const entries = [
    ...group.leftForCurator.map((a) => ({ a, reason: 'untitled_or_neutral' })),
    ...group.ambiguous.map((a) => ({ a, reason: 'ambiguous' }))
  ].sort((x, y) => x.a.id - y.a.id);
  const setFirstId = new Map();
  const setSize = new Map();
  for (const { a } of entries) {
    const key = exactNameKey(a.canonical_name);
    if (!setFirstId.has(key)) setFirstId.set(key, a.id);
    setSize.set(key, (setSize.get(key) || 0) + 1);
  }
  return entries
    .map(({ a, reason }) => {
      const key = exactNameKey(a.canonical_name);
      return {
        id: a.id,
        canonical_name: a.canonical_name,
        member_count: a.member_count,
        reason,
        exactDuplicate: setSize.get(key) > 1,
        setFirstId: setFirstId.get(key)
      };
    })
    .sort((x, y) => (x.setFirstId - y.setFirstId) || (x.id - y.id))
    .map(({ setFirstId: _setFirstId, ...name }) => name);
}

function buildCuratorWork(splitGroups, limit) {
  const total = splitGroups.reduce((n, g) => n + g.leftForCurator.length + g.ambiguous.length, 0);
  const groups = [];
  let shown = 0;
  let exactDuplicates = 0;
  for (const group of splitGroups) {
    const allNames = curatorNamesOf(group);
    const groupDuplicates = allNames.filter((n) => n.exactDuplicate).length;
    // Counted over every group, like `total`, so the page's count is the full
    // one even when the list is capped.
    exactDuplicates += groupDuplicates;
    if (shown >= limit) continue;
    const names = allNames.slice(0, limit - shown);
    if (!names.length) continue;
    shown += names.length;
    groups.push({
      authorityType: group.authorityType,
      // The same-class names the curator names were kept apart from, for context.
      gendered: genderedNamesOf(group)
        .sort((x, y) => x.id - y.id)
        .map((a) => ({ id: a.id, canonical_name: a.canonical_name, member_count: a.member_count })),
      names,
      exactDuplicates: groupDuplicates
    });
  }
  return { groups, total, shown, truncated: shown < total, limit, exactDuplicates };
}

/**
 * Dry-run preview (FR10.1): counts, up to 20 samples per kind, and the full
 * curator work list (capped at `curatorWorkLimit` names). Writes nothing.
 */
async function planRepair({ curatorWorkLimit = CURATOR_WORK_LIMIT } = {}) {
  const data = await computeRepair();
  const mergedAuthorityCount = data.mergeGroups.reduce((n, g) => n + g.merged.length, 0);
  return {
    curatorWork: buildCuratorWork(data.splitGroups, curatorWorkLimit),
    counts: {
      mergeGroups: data.mergeGroups.length,
      mergedAuthorities: mergedAuthorityCount,
      splitGroups: data.splitGroups.length,
      // Every name a split left alone, ambiguous ones included (review R-12).
      leftForCurator: data.splitGroups.reduce((n, g) => n + g.leftForCurator.length + g.ambiguous.length, 0),
      ambiguousNames: data.splitGroups.reduce((n, g) => n + g.ambiguous.length, 0),
      deletableAuthorities: data.deletable.length,
      keptAuthorities: data.kept.length,
      rejectedWithoutReviewer: data.rejectedWithoutReviewer.length,
      zeroLinks: data.zeroLinks.length
    },
    samples: {
      mergeGroups: data.mergeGroups.slice(0, SAMPLE_LIMIT),
      splitGroups: data.splitGroups.slice(0, SAMPLE_LIMIT),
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

// Incident 2027-01-01: the whole delete step ran as one transaction and a
// Turso `HTTP status 429` after 68 s rolled all of it back. Deletes and
// relabels now run in chunks of this many rows, one transaction per chunk,
// so a failure loses at most one chunk and a second apply finishes the rest
// (FR10.6; docs/background-jobs.md "Authority suggestion failure visibility &
// retry").
const CHUNK_SIZE = 200;

function retry(fn) {
  return withTransientRetry(fn, { label: 'authority-repair' });
}

function chunksOf(list, size) {
  const chunks = [];
  for (let i = 0; i < list.length; i += size) chunks.push(list.slice(i, i + size));
  return chunks;
}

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
 * apply holds the lease or a job is active (FR10.1, NFR3), and
 * RepairStoppedError, carrying the counts of what committed, when the apply
 * stops partway (incident 2027-01-01).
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
    // Retried like every other write here, so a 429 on the release does not
    // block suggestion jobs for the lease's 15 minutes; a release that still
    // fails is logged rather than hiding the apply's own outcome.
    try {
      await retry(() => jobs.releaseRepairLease(lease.token));
    } catch (err) {
      void logger.error('authority-repair', 'Releasing the authority repair lease failed; it lapses after 15 minutes.', {
        error: describeError(err)
      });
    }
  }
}

// Review R-13: why an apply stopped. Recorded as `reason` on the
// `admin.authority_repair_applied` audit event (with `completed: false`) and
// used to pick the admin-facing message (docs/background-jobs.md "The
// repair's retry and chunking").
const STOP_REASONS = Object.freeze({
  LEASE_LOST: 'lease_lost',
  DATABASE_ERROR: 'database_error',
  PLAN_FAILED: 'plan_failed'
});

// Thrown when a renewal finds the lease no longer this apply's: it went stale
// and may have been released to a suggestion job, so the apply stops rather
// than merge or delete under a job. Not a database error (review R-13).
class RepairLeaseLostError extends Error {
  constructor() {
    super('The authority repair lost its lease; apply the repair again when no suggestion job is running.');
    this.name = 'RepairLeaseLostError';
  }
}

async function renewLease(lease) {
  const jobs = getDb().authoritySuggestionJobsAsync;
  const renewed = await retry(() => jobs.renewRepairLease(lease.token));
  if (!renewed) throw new RepairLeaseLostError();
  lease.token = renewed;
}

// Thrown when the apply stops partway: an error that is not transient, or one
// that outlasted the retries, a lost lease, or a plan that could not be read.
// `result` holds the counts of what committed before it, which stays, and
// `reason` is one of STOP_REASONS (incident 2027-01-01; review R-13; FR10.1,
// FR10.6).
class RepairStoppedError extends Error {
  constructor(cause, result, reason) {
    super(`The authority repair stopped partway (${reason}): ${cause && cause.message ? cause.message : String(cause)}`);
    this.name = 'RepairStoppedError';
    this.cause = cause;
    this.result = result;
    this.reason = reason;
  }
}

function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

function describeCommitted(result) {
  return `${plural(result.mergedAuthorities, 'authority', 'authorities')} merged,`
    + ` ${result.deletedAuthorities} deleted,`
    + ` ${plural(result.relabeledSuggestions, 'suggestion', 'suggestions')} relabelled and`
    + ` ${plural(result.clearedZeroLinks, 'empty link', 'empty links')} cleared before it stopped`;
}

function describeMergeErrors(result) {
  const count = (result.mergeErrors || []).length;
  if (!count) return '';
  return ` ${plural(count, 'duplicate group', 'duplicate groups')} could not be merged; the server log lists`
    + ` ${count === 1 ? 'it' : 'them'}.`;
}

// The admin-facing explanation of a stopped apply, shown on the preview. Each
// reason gets its own wording, so a lost lease is not reported as a database
// problem and a failed plan does not claim partial work (review R-13).
function describeStoppedRepair(result, reason = STOP_REASONS.DATABASE_ERROR) {
  if (reason === STOP_REASONS.PLAN_FAILED) {
    return 'The repair could not plan the apply, because reading the current authorities failed, so nothing was changed.'
      + ' Apply the repair again; the server log has the error.';
  }
  if (reason === STOP_REASONS.LEASE_LOST) {
    return 'The repair stopped partway because it lost its lock: the lock lapsed, so a suggestion job may have started'
      + ` (${describeCommitted(result)}).${describeMergeErrors(result)}`
      + ` What finished is kept. Check the Jobs page (${JOBS_PAGE_PATH}), and apply the repair again when no suggestion`
      + ' job is running to finish the rest.';
  }
  return `The repair stopped partway because of a database error (${describeCommitted(result)}).`
    + `${describeMergeErrors(result)}`
    + ' What finished is kept; apply the repair again to finish the rest. The server log has the error.';
}

async function applyRepairUnderLease({ userId, lease }) {
  const result = {
    mergeGroups: 0,
    mergedAuthorities: 0,
    deletedAuthorities: 0,
    keptAuthorities: 0,
    relabeledSuggestions: 0,
    clearedZeroLinks: 0,
    mergeErrors: []
  };
  const progress = { planned: false };
  try {
    return await runRepairUnits({ userId, lease, result, progress });
  } catch (err) {
    let reason = STOP_REASONS.DATABASE_ERROR;
    if (err instanceof RepairLeaseLostError) reason = STOP_REASONS.LEASE_LOST;
    else if (!progress.planned) reason = STOP_REASONS.PLAN_FAILED;
    throw new RepairStoppedError(err, result, reason);
  }
}

async function runRepairUnits({ userId, lease, result, progress }) {
  const db = getDb();
  const curationActions = require('./knowledge-curation-actions');
  const data = await retry(() => computeRepair());
  progress.planned = true;
  result.keptAuthorities = data.kept.length;

  // Each unit (one merge group, one chunk of deletes or relabels, the zero-link
  // clear) is one transaction, retried whole on a transient error (FR9.1), so
  // a retry never sees half a unit. Counts are added only after a unit
  // commits, so a retried unit is not counted twice. The lease is renewed
  // before every unit after the first, keeping it live however long the apply
  // runs (review R-10).
  let unitsRun = 0;
  async function runUnit(fn) {
    if (unitsRun > 0) await renewLease(lease);
    unitsRun += 1;
    return retry(() => db.withTransactionAsync(fn));
  }

  // FR10.2: the authority merge path (validated, transactional per group).
  // That path moves members by a bulk UPDATE and records nothing per entity,
  // so the repair reads the merged authorities' members first and writes one
  // entity_changes row per moved link in the same transaction (review R-05,
  // FR6.1; docs/development-principles.md "Keep Evidence Traceable").
  for (const group of data.mergeGroups) {
    const mergeResult = await runUnit(async () => {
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
  if (!data.unknownTables.length) {
    for (const chunk of chunksOf(data.deletable, CHUNK_SIZE)) {
      const ids = chunk.map((a) => a.id);
      const res = await runUnit(() => db.runAsync(`
        DELETE FROM authorities
        WHERE id IN (${ids.map(() => '?').join(', ')})
          AND NOT EXISTS (SELECT 1 FROM entities e WHERE e.authority_id = authorities.id)
          AND NOT EXISTS (SELECT 1 FROM authority_link_suggestions s WHERE s.suggested_authority_id = authorities.id)
          AND COALESCE(TRIM(description), '') = ''
          AND (properties IS NULL OR TRIM(properties) IN ('', '{}'))
          AND COALESCE(TRIM(external_source), '') = ''
          AND COALESCE(TRIM(external_key), '') = ''
      `, ids));
      result.deletedAuthorities += Number(res?.changes || 0);
    }
  }

  // FR10.4, by the ids the plan found; the guard keeps a suggestion a curator
  // reviewed since the plan.
  for (const chunk of chunksOf(data.rejectedWithoutReviewer, CHUNK_SIZE)) {
    const ids = chunk.map((s) => Number(s.id));
    const res = await runUnit(() => db.runAsync(`
      UPDATE authority_link_suggestions
      SET status = 'superseded'
      WHERE id IN (${ids.map(() => '?').join(', ')})
        AND status = 'rejected' AND reviewed_by_user_id IS NULL
    `, ids));
    result.relabeledSuggestions += Number(res?.changes || 0);
  }

  // FR10.5: a stored 0 is not a link (NFR3). One bulk statement.
  const cleared = await runUnit(() => db.runAsync('UPDATE entities SET authority_id = NULL WHERE authority_id = 0'));
  result.clearedZeroLinks = Number(cleared?.changes || 0);

  return result;
}

module.exports = {
  planRepair,
  applyRepair,
  describeBlockingJob,
  describeStoppedRepair,
  RepairUnavailableError,
  RepairStoppedError,
  RepairLeaseLostError,
  STOP_REASONS,
  SAMPLE_LIMIT,
  CURATOR_WORK_LIMIT,
  JOBS_PAGE_PATH,
  CHUNK_SIZE
};
