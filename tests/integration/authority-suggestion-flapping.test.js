'use strict';

// Regression tests for authority link flapping (intent 261230). Before the
// fix the suggestion job wrote each pair's authority onto both entities, so an
// entity paired with differently named partners was relinked once per pair,
// established links were overwritten, punctuation variants created duplicate
// authorities, suggest-only pairs created authorities, and one transient error
// failed the whole run. Requirement IDs are from the intent's
// requirements.md; the behaviour is documented in
// docs/knowledge-graph-design.md "Authority Suggestion Jobs" and
// docs/background-jobs.md "Authority suggestion failure visibility & retry".

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret-for-jest-only-32ch';
process.env.DISABLE_BACKGROUND_WORKER = '1';
process.env.DATABASE_DRIVER = 'sqljs';
process.env.STORAGE_DRIVER = 'local';

// The embedding model is never loaded. Each entity's citation passage carries
// a `VEC:<key>` tag; the fake embedder returns the vector for that key, so a
// test sets each pair's cosine similarity: same/same = 1.0, same/near = 0.8.
// `o<k>` keys are 0.8 to `same` and 0.64 to each other (each has its own
// orthogonal component), so many entities can each pair suggest-only with one
// linked entity while their pairs among themselves are discarded.
jest.mock('@huggingface/transformers', () => {
  const DIM = 128;
  function pad(values) {
    const vector = new Array(DIM).fill(0);
    values.forEach((value, i) => { vector[i] = value; });
    return vector;
  }
  const vectors = {
    same: pad([1, 0, 0, 0]),
    near: pad([0.8, 0.6, 0, 0])
  };
  function vectorFor(key) {
    if (vectors[key]) return vectors[key];
    const match = /^o(\d+)$/.exec(key || '');
    if (match && Number(match[1]) + 4 < DIM) {
      const vector = pad([0.8]);
      vector[Number(match[1]) + 4] = 0.6;
      return vector;
    }
    return pad([0, 0, 0, 1]);
  }
  return {
    pipeline: jest.fn().mockResolvedValue(async function fakeEmbedder(texts) {
      return texts.map((text) => {
        const match = /VEC:([a-z0-9]+)/.exec(text);
        return { data: Float32Array.from(vectorFor(match && match[1])) };
      });
    })
  };
});

let db;
let runCycle;
let seq = 0;

beforeAll(async () => {
  jest.resetModules();
  const server = require('../../server');
  await server.initApp();
  db = require('../../database/db');
  runCycle = require('../../utils/worker-authority-suggestion').runAuthoritySuggestionWorkerCycle;
  // Counts every authority_id write, whichever code path makes it (NFR2).
  await db.runAsync('CREATE TABLE IF NOT EXISTS test_authority_write_log (entity_id INTEGER NOT NULL)');
  await db.runAsync(`
    CREATE TRIGGER IF NOT EXISTS test_authority_write_trigger
    AFTER UPDATE OF authority_id ON entities
    BEGIN
      INSERT INTO test_authority_write_log (entity_id) VALUES (NEW.id);
    END
  `);
}, 180_000);

afterEach(() => {
  jest.restoreAllMocks();
});

async function makeCollection(name) {
  return await db.collectionsAsync.create({
    name, description: null, is_public: false, is_world_public: false,
    allow_export: false, auto_group_pages: false, createdBy: null
  });
}

async function seed(collectionId, name, { type = 'person', vec = 'same', authorityId = null } = {}) {
  seq += 1;
  const docId = await db.documentsAsync.create({
    title: `Flapping doc ${seq}`, date_created: '1890-01-01',
    description: null, image_path: `/uploads/flapping-${seq}.png`, metadata: {}
  });
  await db.documentCollectionsAsync.add(docId, collectionId);
  const entityId = await db.entitiesAsync.create({
    entity_type: type, canonical_name: name, description: null, properties: {}, authority_id: authorityId
  });
  const transcriptId = await db.transcriptsAsync.create({
    document_id: docId, content: name, transcriber: 'Test', version: 1, notes: null, is_best: true
  });
  await db.citationsAsync.create({
    entity_id: entityId, relationship_id: null, transcript_id: transcriptId,
    document_id: docId, passage_start: 0, passage_end: name.length, passage_text: `${name} VEC:${vec}`,
    extraction_method: 'test', extraction_model: 'jest', confidence: 1,
    approval_status: 'approved', approval_method: 'manual'
  });
  return entityId;
}

async function makeAuthority(name, type = 'person') {
  return await db.authoritiesAsync.create({ authority_type: type, canonical_name: name, description: null, properties: {} });
}

async function queueJob(collectionId) {
  return await db.authoritySuggestionJobsAsync.create({
    collection_id: collectionId, fuzzy_threshold: 0.3, pending_threshold: 0.75, auto_approve_threshold: 0.92
  });
}

// Runs worker cycles until the given job has left `queued`; the claim takes
// the oldest queued job first. A cycle that throws is caught so the test can
// inspect the job afterwards (FR9.5).
async function runUntilClaimed(jobId) {
  for (let i = 0; i < 5; i += 1) {
    try {
      await runCycle();
    } catch (_) { /* inspected through the job row */ }
    const job = await db.authoritySuggestionJobsAsync.getById(jobId);
    if (job.status !== 'queued') return job;
  }
  return await db.authoritySuggestionJobsAsync.getById(jobId);
}

async function runJob(collectionId) {
  return await runUntilClaimed(await queueJob(collectionId));
}

async function authorityOf(entityId) {
  return (await db.getAsync('SELECT authority_id FROM entities WHERE id = ?', [entityId])).authority_id;
}

async function writeCount(entityId) {
  return Number((await db.getAsync(
    'SELECT COUNT(*) AS n FROM test_authority_write_log WHERE entity_id = ?', [entityId]
  )).n);
}

function progressOf(job) {
  return job.progress_json ? JSON.parse(job.progress_json) : null;
}

// The job's link write. Before the fix the job wrote links with
// assignAuthority; after it, with linkAuthorityIfUnset. Failure injection
// wraps both, so these tests fail on the old code for the reason they name.
function wrapLinkWrite(before) {
  const spies = ['assignAuthority', 'linkAuthorityIfUnset'].map((method) => {
    const original = db.entitiesAsync[method].bind(db.entitiesAsync);
    return jest.spyOn(db.entitiesAsync, method).mockImplementation(async (...args) => {
      await before(...args);
      return original(...args);
    });
  });
  return { mockRestore: () => spies.forEach((spy) => spy.mockRestore()) };
}

describe('clustering: one write per entity, order-independent (FR1.1, FR1.3, NFR1, NFR2)', () => {
  async function scenario(surname, names) {
    const collectionId = await makeCollection(`Flap order ${surname}`);
    const ids = [];
    for (const name of names) ids.push(await seed(collectionId, `${name} ${surname}`));
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    const authorities = await Promise.all(ids.map(authorityOf));
    const writes = await Promise.all(ids.map(writeCount));
    return { authorities, writes };
  }

  it('an entity paired with differently named partners is written once and all end on one authority, in either order', async () => {
    const forward = await scenario('Flapwick', ['Royal M.', 'Royal', 'Royal T.']);
    const backward = await scenario('Flapton', ['Royal T.', 'Royal', 'Royal M.']);
    for (const run of [forward, backward]) {
      expect(run.authorities.every(Boolean)).toBe(true);
      expect(new Set(run.authorities).size).toBe(1);
      expect(run.writes).toEqual([1, 1, 1]);
    }
  });

  it('a chain across incompatible names (Mr / Mrs) links nobody and is counted (FR1.1 example, FR1.4, FR4.2)', async () => {
    const collectionId = await makeCollection('Flap chain');
    const ids = [
      await seed(collectionId, 'Mr Royal Quintavle'),
      await seed(collectionId, 'Royal M. Quintavle'),
      await seed(collectionId, 'Mrs Royal Quintavle')
    ];
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    for (const id of ids) expect(await authorityOf(id)).toBeNull();
    expect(progressOf(job)).toMatchObject({ splitComponents: 1, unlinkedBySplit: 3 });
  });
});

describe('established links are never overwritten (FR2.1-FR2.3, NFR3)', () => {
  it('an already-linked member keeps its authority and its cluster joins it', async () => {
    const curated = await makeAuthority('Quist, Ada (curated)');
    const collectionId = await makeCollection('Flap linked');
    const linked = await seed(collectionId, 'Ada Quistover', { authorityId: curated });
    const other = await seed(collectionId, 'Ada Quistover');
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    expect(await authorityOf(linked)).toBe(curated);
    expect(await authorityOf(other)).toBe(curated);
    expect(await writeCount(linked)).toBe(0);
  });

  it('a cluster split across two authorities links nobody and suggests each authority once', async () => {
    const p = await makeAuthority('Quorn, Bea (Halifax)');
    const q = await makeAuthority('Quorn, Bea (Truro)');
    const collectionId = await makeCollection('Flap conflict');
    const onP = await seed(collectionId, 'Bea Quornwell', { authorityId: p });
    const onQ = await seed(collectionId, 'Bea Quornwell', { authorityId: q });
    const unlinked = await seed(collectionId, 'Bea Quornwell');

    const job = await runJob(collectionId);

    expect(job.status).toBe('done');
    expect(await authorityOf(onP)).toBe(p);
    expect(await authorityOf(onQ)).toBe(q);
    expect(await authorityOf(unlinked)).toBeNull();
    const suggestions = await db.allAsync(
      "SELECT suggested_authority_id FROM authority_link_suggestions WHERE entity_id = ? AND status = 'pending' ORDER BY suggested_authority_id",
      [unlinked]
    );
    expect(suggestions.map((s) => s.suggested_authority_id)).toEqual([p, q].sort((a, b) => a - b));
    expect(progressOf(job)).toMatchObject({ conflictingClusters: 1 });
  });
});

describe('one authority per normalized name (FR3.1, FR3.2, FR3.4)', () => {
  it('"R. Vesk" and "R Vesk" end on the existing authority and no second one is created', async () => {
    const existing = await makeAuthority('R Veskmoor');
    const collectionId = await makeCollection('Flap punctuation');
    const dotted = await seed(collectionId, 'R. Veskmoor');
    const plain = await seed(collectionId, 'R Veskmoor');
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    expect(await authorityOf(dotted)).toBe(existing);
    expect(await authorityOf(plain)).toBe(existing);
    const rows = await db.allAsync("SELECT id FROM authorities WHERE canonical_name LIKE '%Veskmoor%'");
    expect(rows).toHaveLength(1);
  });

  it('a suggest-only pair with no authority creates no authority and no suggestion, and is counted', async () => {
    const collectionId = await makeCollection('Flap suggest only');
    const a = await seed(collectionId, 'Cyrus Pellingham', { vec: 'same' });
    const b = await seed(collectionId, 'Cyrus Q. Pellingham', { vec: 'near' });
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    const authorities = await db.allAsync("SELECT id FROM authorities WHERE canonical_name LIKE '%Pellingham%'");
    expect(authorities).toHaveLength(0);
    const suggestions = await db.allAsync(
      'SELECT id FROM authority_link_suggestions WHERE entity_id IN (?, ?)', [a, b]
    );
    expect(suggestions).toHaveLength(0);
    expect(progressOf(job)).toMatchObject({ droppedSuggestOnlyPairs: 1 });
  });
});

describe('compatible-name auto-approval (FR4.1, FR4.3)', () => {
  it('"Mr Wrenn" and "Mrs Wrenn" are not auto-linked', async () => {
    const collectionId = await makeCollection('Flap honorific');
    const mr = await seed(collectionId, 'Mr Doyle Wrennick');
    const mrs = await seed(collectionId, 'Mrs Doyle Wrennick');
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    expect(await authorityOf(mr)).toBeNull();
    expect(await authorityOf(mrs)).toBeNull();
  });

  it('"Tarrow Bay" and "Tarrow Bay, California" are not auto-linked', async () => {
    const collectionId = await makeCollection('Flap place qualifier');
    const bare = await seed(collectionId, 'Tarrowmere Bay', { type: 'place' });
    const qualified = await seed(collectionId, 'Tarrowmere Bay, California', { type: 'place' });
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    expect(await authorityOf(bare)).toBeNull();
    expect(await authorityOf(qualified)).toBeNull();
  });
});

// Review R-17: the job read only a name's leading honorific, so a couple
// ("Mr & Mrs Harlan Tarrantby") counted as male and an inverted name
// ("Wardlowe, Mrs.") as untitled, and either could be auto-linked to one
// person's authority. The job now shares the repair's classifier: a couple is
// `ambiguous`, never auto-linked through the exact or the embedding path, and
// becomes a pending suggestion toward its partner's authority instead. Since
// review R-18 an inverted name takes its title's class, so "Wardlowe, Mrs."
// is female and stays apart from "Mr Wardlowe" by the honorific mismatch
// (FR4.1a, FR4.3, FR4.4, FR3.4; docs/knowledge-graph-design.md "Compatible
// names").
describe('couple and inverted names are never auto-linked to the wrong class (review R-17, R-18)', () => {
  async function pendingSuggestions(entityId) {
    return (await db.allAsync(
      "SELECT suggested_authority_id FROM authority_link_suggestions WHERE entity_id = ? AND status = 'pending' ORDER BY suggested_authority_id",
      [entityId]
    )).map((row) => Number(row.suggested_authority_id));
  }

  it.each([
    ['exact path, couple', 'Mr & Mrs Harlan Tarrantby', 'Harlan Tarrantby'],
    ['exact path, inverted', 'Wardlowe, Mrs.', 'Mr Wardlowe'],
    ['embedding path, couple', 'Mr. and Mrs. Corwin Balfreth', 'Corwin Balfreth']
  ])('%s: "%s" stays unlinked and gets a pending suggestion for "%s"\'s authority', async (label, ambiguousName, partnerName) => {
    const authority = Number(await makeAuthority(`${partnerName} (curated)`));
    const collectionId = await makeCollection(`Flap ambiguous ${label}`);
    const partner = await seed(collectionId, partnerName, { authorityId: authority });
    const ambiguous = await seed(collectionId, ambiguousName);

    const job = await runJob(collectionId);

    expect(job.status).toBe('done');
    expect(await authorityOf(ambiguous)).toBeNull();
    expect(await writeCount(ambiguous)).toBe(0);
    expect(await pendingSuggestions(ambiguous)).toEqual([authority]);
    expect(Number(await authorityOf(partner))).toBe(authority);
  });

  it('a pair of two ordinary names still links as before', async () => {
    const collectionId = await makeCollection('Flap ambiguous control');
    const dotted = await seed(collectionId, 'Mr. Alvin Dunsmere');
    const plain = await seed(collectionId, 'Mr Alvin Dunsmere');
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    expect(await authorityOf(dotted)).toBeTruthy();
    expect(await authorityOf(dotted)).toBe(await authorityOf(plain));
  });
});

// Review R-18: R-17's `ambiguous` rule also caught titled names that are not
// couples ("Rev. Dr. John Smith", "Smith, Sir John"), so two identical such
// entities were suggest-only and, with no authority yet, got nothing. The
// class is now narrowed to couples, and an inverted name takes the class of
// its title after the comma (FR4.1a, FR4.4; docs/knowledge-graph-design.md
// "Compatible names").
describe('titled names that are not couples link again (review R-18)', () => {
  it('two identical "Rev. Dr." entities link to one new authority', async () => {
    const collectionId = await makeCollection('Flap titled identical');
    const first = await seed(collectionId, 'Rev. Dr. Josiah Pembertwill');
    const second = await seed(collectionId, 'Rev. Dr. Josiah Pembertwill');
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    expect(await authorityOf(first)).toBeTruthy();
    expect(await authorityOf(first)).toBe(await authorityOf(second));
    expect(progressOf(job)).toMatchObject({ authoritiesCreated: 1, droppedSuggestOnlyPairs: 0 });
  });

  it('an inverted female name links with the same female name', async () => {
    const collectionId = await makeCollection('Flap inverted female');
    const inverted = await seed(collectionId, 'Quellbury, Mrs.');
    const leading = await seed(collectionId, 'Mrs. Quellbury');
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    expect(await authorityOf(inverted)).toBeTruthy();
    expect(await authorityOf(inverted)).toBe(await authorityOf(leading));
  });

  it('an inverted female name is still never linked with a male name', async () => {
    const collectionId = await makeCollection('Flap inverted mismatch');
    const inverted = await seed(collectionId, 'Ravensholt, Mrs.');
    const male = await seed(collectionId, 'Mr. Ravensholt');
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    expect(await authorityOf(inverted)).toBeNull();
    expect(await authorityOf(male)).toBeNull();
  });
});

// Plan Step 44 (v115 repair preview): the job classed Mrs, Miss and Ms as one
// `female` class, so "Miss Fisk" and "Mrs Fisk" auto-linked, though in this
// corpus they are often a daughter and her mother. A married (Mrs, Mme,
// Madame; Lady until review R-22 made it ambiguous) and an unmarried (Miss, Mlle) female name are now different
// classes, and a Ms or Madam name is ambiguous, never auto-linked through the
// exact or the embedding path (FR4.1a, FR4.4, NFR3;
// docs/knowledge-graph-design.md "Compatible names").
describe('Miss and Mrs are never auto-linked; Ms is ambiguous (plan Step 44)', () => {
  it.each([
    ['exact path, Miss and Mrs', 'Miss Fiskerton', 'Mrs Fiskerton'],
    ['embedding path, Miss and Mrs', 'Miss Adela Fiskholme', 'Mrs. Adela M. Fiskholme'],
    ['exact path, inverted Miss and Mrs', 'Fisklade, Miss', 'Mrs. Fisklade'],
    ['exact path, Ms and Mrs', 'Ms Pomfreyton', 'Mrs Pomfreyton'],
    ['exact path, Ms and untitled', 'Ms. Odile Pomfret', 'Odile Pomfret'],
    ['exact path, Ms and Ms', 'Ms Pomfrayne', 'Ms Pomfrayne'],
    ['embedding path, Ms and Miss', 'Ms Odile Pomberly', 'Miss Odile J. Pomberly']
  ])('%s: "%s" and "%s" stay unlinked', async (label, nameA, nameB) => {
    const collectionId = await makeCollection(`Flap female classes ${label}`);
    const a = await seed(collectionId, nameA);
    const b = await seed(collectionId, nameB);
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    expect(await authorityOf(a)).toBeNull();
    expect(await authorityOf(b)).toBeNull();
    expect(await writeCount(a)).toBe(0);
    expect(await writeCount(b)).toBe(0);
  });

  it('two "Miss" names of one person still link, as do two "Mrs" names', async () => {
    const collectionId = await makeCollection('Flap female classes control');
    const missDot = await seed(collectionId, 'Miss Harriet Quenby');
    const miss = await seed(collectionId, 'Miss Harriet Quenby.');
    const mrsDot = await seed(collectionId, 'Mrs. Harriet Quenbury');
    const mrs = await seed(collectionId, 'Mrs Harriet Quenbury');
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    expect(await authorityOf(missDot)).toBeTruthy();
    expect(await authorityOf(missDot)).toBe(await authorityOf(miss));
    expect(await authorityOf(mrsDot)).toBeTruthy();
    expect(await authorityOf(mrsDot)).toBe(await authorityOf(mrs));
    expect(await authorityOf(missDot)).not.toBe(await authorityOf(mrsDot));
  });
});

// Review R-22 (plan Step 46): Step 44 filed "Lady" as married, so the job
// auto-linked "Lady Fisk" with "Mrs Fisk". In this corpus "Lady" is a knight's
// wife ("Lady Fisk") or a peer's daughter, often unmarried ("Lady Mary Fisk"),
// so a Lady name is ambiguous: never auto-linked through the exact or the
// embedding path, not even with an identical Lady name (FR4.1a, FR4.4, NFR3;
// docs/knowledge-graph-design.md "Compatible names").
describe('a Lady name is ambiguous and never auto-linked (review R-22)', () => {
  it.each([
    ['exact path, Lady and Mrs', 'Lady Fenmarsh', 'Mrs Fenmarsh'],
    ['exact path, Lady and Miss', 'Lady Fenholt', 'Miss Fenholt'],
    ['exact path, Lady and Lady', 'Lady Fenwycke', 'Lady Fenwycke'],
    ['embedding path, Lady and Mrs', 'Lady Mary Fenbridge', 'Mrs. Mary M. Fenbridge']
  ])('%s: "%s" and "%s" stay unlinked', async (label, nameA, nameB) => {
    const collectionId = await makeCollection(`Flap Lady ${label}`);
    const a = await seed(collectionId, nameA);
    const b = await seed(collectionId, nameB);
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    expect(await authorityOf(a)).toBeNull();
    expect(await authorityOf(b)).toBeNull();
    expect(await writeCount(a)).toBe(0);
    expect(await writeCount(b)).toBe(0);
  });

  it.each([
    ['Mme', 'Mme Odile Fenworth', 'Mme. Odile Fenworth'],
    ['Madame', 'Madame Lucie Fenlowe', 'Madame Lucie Fenlowe'],
    ['Mrs', 'Mrs. Agnes Fenchurch', 'Mrs Agnes Fenchurch']
  ])('two "%s" names of one person still link (married stays married)', async (label, nameA, nameB) => {
    const collectionId = await makeCollection(`Flap Lady control ${label}`);
    const a = await seed(collectionId, nameA);
    const b = await seed(collectionId, nameB);
    const job = await runJob(collectionId);
    expect(job.status).toBe('done');
    expect(await authorityOf(a)).toBeTruthy();
    expect(await authorityOf(a)).toBe(await authorityOf(b));
  });
});

describe('audit trail and reruns (FR6.1, FR6.2, FR1.3, NFR2)', () => {
  let collectionId;
  let first;
  let second;
  let otherAuthority;
  let pendingId;

  it('each link has an entity_changes row and the entity\'s other pending suggestions are superseded', async () => {
    otherAuthority = await makeAuthority('Gilbert Hartewell');
    collectionId = await makeCollection('Flap audit');
    first = await seed(collectionId, 'Gil Hartewell');
    second = await seed(collectionId, 'Gil Hartewell');
    pendingId = (await db.runAsync(`
      INSERT INTO authority_link_suggestions (entity_id, suggested_authority_id, confidence, match_method, status)
      VALUES (?, ?, 0.8, 'embedding', 'pending')
    `, [first, otherAuthority])).lastInsertRowid;

    const job = await runJob(collectionId);

    expect(job.status).toBe('done');
    const target = await authorityOf(first);
    expect(target).toBeTruthy();
    expect(await authorityOf(second)).toBe(target);
    for (const id of [first, second]) {
      const changes = await db.allAsync(
        "SELECT * FROM entity_changes WHERE entity_id = ? AND field = 'authority_id'", [id]
      );
      expect(changes).toHaveLength(1);
      expect(changes[0].old_value).toBeNull();
      expect(changes[0].new_value).toBe(String(target));
      expect(changes[0].changed_by_user_id).toBeNull();
      expect(changes[0].change_note).toContain(`job #${job.id}`);
    }
    const pending = await db.getAsync('SELECT status, reviewed_by_user_id FROM authority_link_suggestions WHERE id = ?', [pendingId]);
    expect(pending.status).toBe('superseded');
    expect(pending.reviewed_by_user_id).toBeNull();
  });

  it('a second run over the same data writes no link and no entity_changes row', async () => {
    const writesBefore = (await writeCount(first)) + (await writeCount(second));
    const changesBefore = Number((await db.getAsync(
      'SELECT COUNT(*) AS n FROM entity_changes WHERE entity_id IN (?, ?)', [first, second]
    )).n);

    const job = await runJob(collectionId);

    expect(job.status).toBe('done');
    expect((await writeCount(first)) + (await writeCount(second))).toBe(writesBefore);
    const changesAfter = Number((await db.getAsync(
      'SELECT COUNT(*) AS n FROM entity_changes WHERE entity_id IN (?, ?)', [first, second]
    )).n);
    expect(changesAfter).toBe(changesBefore);
  });
});

describe('resilience and status guards (FR9.1-FR9.5, NFR4)', () => {
  it('a transient error thrown by one link write is retried and the run finishes done', async () => {
    const collectionId = await makeCollection('Flap transient');
    const a = await seed(collectionId, 'Jem Talbotson');
    const b = await seed(collectionId, 'Jem Talbotson');
    let thrown = false;
    wrapLinkWrite(async () => {
      if (!thrown) {
        thrown = true;
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      }
    });

    const job = await runJob(collectionId);

    expect(thrown).toBe(true);
    expect(job.status).toBe('done');
    expect(await authorityOf(a)).toBeTruthy();
    expect(await authorityOf(b)).toBe(await authorityOf(a));
  }, 30_000);

  it('a job force-failed during the run stays failed', async () => {
    const collectionId = await makeCollection('Flap force fail');
    await seed(collectionId, 'Kit Vargason');
    await seed(collectionId, 'Kit Vargason');
    const jobId = await queueJob(collectionId);
    let forced = false;
    wrapLinkWrite(async () => {
      if (!forced) {
        forced = true;
        await db.authoritySuggestionJobsAsync.forceFail(jobId);
      }
    });

    const job = await runUntilClaimed(jobId);

    expect(forced).toBe(true);
    expect(job.status).toBe('failed');
  });

  it('when the error log write itself throws, the job still ends failed', async () => {
    const collectionId = await makeCollection('Flap log failure');
    await seed(collectionId, 'Lou Marshwood');
    await seed(collectionId, 'Lou Marshwood');
    wrapLinkWrite(async () => {
      throw new Error('disk image is malformed');
    });
    const appendLog = db.authoritySuggestionJobsAsync.appendLog.bind(db.authoritySuggestionJobsAsync);
    jest.spyOn(db.authoritySuggestionJobsAsync, 'appendLog').mockImplementation(async (id, text) => {
      if (String(text).includes('ERROR')) throw new Error('log write failed');
      return appendLog(id, text);
    });

    const job = await runJob(collectionId);

    expect(job.status).toBe('failed');
    expect(job.error).toContain('disk image is malformed');
  });

  it('a retried job continues: no first-pass rewrite, curator link kept, counts carried (FR9.3)', async () => {
    const collectionId = await makeCollection('Flap retry');
    const a1 = await seed(collectionId, 'Hal Ostrandel');
    const a2 = await seed(collectionId, 'Hal Ostrandel');
    const b1 = await seed(collectionId, 'Ivo Pruettner');
    const b2 = await seed(collectionId, 'Ivo Pruettner');
    const b3 = await seed(collectionId, 'Ivo Pruettner');
    const spy = wrapLinkWrite(async (entityId) => {
      if (entityId === b1) throw new Error('simulated outage');
    });

    const failed = await runJob(collectionId);
    expect(failed.status).toBe('failed');
    expect(await authorityOf(a1)).toBeTruthy();
    expect(await authorityOf(b1)).toBeNull();
    spy.mockRestore();

    // A curator links one not-yet-processed entity in between.
    const curated = await makeAuthority('Pruettner, Ivo (curated)');
    await db.entitiesAsync.assignAuthority(b2, curated);

    const retry = await db.authoritySuggestionJobsAsync.retry(failed.id);
    expect(retry.status).toBe('queued');
    const job = await runUntilClaimed(retry.newJobId);

    expect(job.status).toBe('done');
    expect(await writeCount(a1)).toBe(1);
    expect(await writeCount(a2)).toBe(1);
    expect(await authorityOf(b2)).toBe(curated);
    expect(await authorityOf(b1)).toBe(curated);
    expect(await authorityOf(b3)).toBe(curated);
    expect(progressOf(job)).toMatchObject({ links: 4 });
    expect(job.auto_approved_count).toBe(4);
  });

  // Review R-02: split, unlinked-by-split, dropped suggest-only and
  // skipped-generic counts describe the data set, not work done, so a retry
  // recomputes them; only the work counters carry over (FR1.4, FR9.3).
  it('a retried job reports the data-set counts of a single run and adds up the work counts (review R-02)', async () => {
    await db.authorityGenericTermsAsync.createManual({ term: 'Zeb Grimmelshaw', entity_type: 'person', status: 'active' });

    async function seedCounterScenario(collectionId) {
      const ids = {};
      // One split chain (Mr / Mrs): splitComponents 1, unlinkedBySplit 3.
      await seed(collectionId, 'Mr Royal Kesterbow');
      await seed(collectionId, 'Royal M. Kesterbow');
      await seed(collectionId, 'Mrs Royal Kesterbow');
      // One suggest-only pair with no authority: droppedSuggestOnlyPairs 1.
      await seed(collectionId, 'Cyrus Bellwhistle', { vec: 'same' });
      await seed(collectionId, 'Cyrus Q. Bellwhistle', { vec: 'near' });
      // One generic pair: skippedGeneric 1.
      await seed(collectionId, 'Zeb Grimmelshaw');
      await seed(collectionId, 'Zeb Grimmelshaw');
      // One linkable cluster.
      ids.h1 = await seed(collectionId, 'Hal Brindlecomb');
      ids.h2 = await seed(collectionId, 'Hal Brindlecomb');
      return ids;
    }

    const referenceCollection = await makeCollection('Flap counters reference');
    await seedCounterScenario(referenceCollection);
    const reference = progressOf(await runJob(referenceCollection));

    const collectionId = await makeCollection('Flap counters retry');
    const ids = await seedCounterScenario(collectionId);
    // The first pass goes through every phase, then fails on its last log line.
    const appendLog = db.authoritySuggestionJobsAsync.appendLog.bind(db.authoritySuggestionJobsAsync);
    const logSpy = jest.spyOn(db.authoritySuggestionJobsAsync, 'appendLog').mockImplementation(async (id, text) => {
      if (String(text).includes('] Done.')) throw new Error('simulated failure after the last phase');
      return appendLog(id, text);
    });
    const failed = await runJob(collectionId);
    logSpy.mockRestore();
    expect(failed.status).toBe('failed');
    const first = progressOf(failed);

    // A curator unlinks one entity, so the retry has one link of its own to make.
    await db.entitiesAsync.assignAuthority(ids.h2, null);

    const retry = await db.authoritySuggestionJobsAsync.retry(failed.id);
    const job = await runUntilClaimed(retry.newJobId);
    expect(job.status).toBe('done');
    const second = progressOf(job);

    for (const key of ['splitComponents', 'unlinkedBySplit', 'droppedSuggestOnlyPairs', 'skippedGeneric']) {
      expect(reference[key]).toBeGreaterThan(0);
      expect({ key, value: second[key] }).toEqual({ key, value: reference[key] });
    }
    expect(second.links).toBe(first.links + 1);
    expect(second.authoritiesCreated).toBe(first.authoritiesCreated);
    expect(second.conflictingClusters).toBe(first.conflictingClusters);
    expect(second.suggestions).toBe(first.suggestions);
  });

  // Review R-03: a curator link made after the job read the cluster's links
  // and before it wrote them makes the cluster conflicting; the job keeps the
  // curator's link, links nobody else, suggests per FR2.3 and counts it
  // (FR2.2, FR2.3, FR1.4).
  it('a member linked by a curator mid-run turns its cluster conflicting (review R-03)', async () => {
    const collectionId = await makeCollection('Flap mid-run curator');
    const n1 = await seed(collectionId, 'Nell Fothergate');
    const n2 = await seed(collectionId, 'Nell Fothergate');
    const n3 = await seed(collectionId, 'Nell Fothergate');
    const curated = Number(await makeAuthority('Fothergate, Nell (curated)'));
    let injected = false;
    const original = db.entitiesAsync.linkAuthorityIfUnset.bind(db.entitiesAsync);
    jest.spyOn(db.entitiesAsync, 'linkAuthorityIfUnset').mockImplementation(async (entityId, ...rest) => {
      if (!injected) {
        injected = true;
        await db.runAsync('UPDATE entities SET authority_id = ? WHERE id = ?', [curated, entityId]);
      }
      return original(entityId, ...rest);
    });

    const job = await runJob(collectionId);

    expect(injected).toBe(true);
    expect(job.status).toBe('done');
    expect(await authorityOf(n1)).toBe(curated);
    expect(await authorityOf(n2)).toBeNull();
    expect(await authorityOf(n3)).toBeNull();
    const target = await db.getAsync("SELECT id FROM authorities WHERE canonical_name = 'Nell Fothergate'");
    const expected = [curated, ...(target ? [Number(target.id)] : [])].sort((a, b) => a - b);
    for (const id of [n2, n3]) {
      const rows = await db.allAsync(
        "SELECT suggested_authority_id FROM authority_link_suggestions WHERE entity_id = ? AND status = 'pending' ORDER BY suggested_authority_id",
        [id]
      );
      expect(rows.map((r) => Number(r.suggested_authority_id))).toEqual(expected);
    }
    expect(progressOf(job)).toMatchObject({ conflictingClusters: 1, skippedLinks: 1, links: 0 });
    expect(job.log).toMatch(/linked by someone else while the job ran/);
  });

  // Review R-04: the suggest-only phase can run over many pairs; it saves
  // progress (and so checks the job is still running) every 100 pairs
  // (FR9.2, FR9.4).
  describe('suggest-only phase progress (review R-04)', () => {
    const PAIRS = 110;

    async function seedSuggestOnlyScenario(label, given, surname) {
      const collectionId = await makeCollection(`Flap suggest-only phase ${label}`);
      const authority = await makeAuthority(`${given} ${surname}`);
      await seed(collectionId, `${given} ${surname}`, { authorityId: authority });
      for (let k = 1; k <= PAIRS; k += 1) {
        await seed(collectionId, `${given} K. ${surname}`, { vec: `o${k}` });
      }
      return collectionId;
    }

    it('a job force-failed during the phase stops within 100 pairs and stays failed', async () => {
      const collectionId = await seedSuggestOnlyScenario('force', 'Opal', 'Thrushcombe');
      const jobId = await queueJob(collectionId);
      let calls = 0;
      const original = db.authorityLinkSuggestionsAsync.createIfMissing.bind(db.authorityLinkSuggestionsAsync);
      jest.spyOn(db.authorityLinkSuggestionsAsync, 'createIfMissing').mockImplementation(async (...args) => {
        calls += 1;
        if (calls === 1) await db.authoritySuggestionJobsAsync.forceFail(jobId);
        return original(...args);
      });

      const job = await runUntilClaimed(jobId);

      expect(calls).toBeGreaterThan(0);
      expect(calls).toBeLessThanOrEqual(100);
      expect(job.status).toBe('failed');
    }, 120_000);

    it('the heartbeat is written during the phase, not only at the end', async () => {
      const collectionId = await seedSuggestOnlyScenario('heartbeat', 'Pia', 'Gorsemoor');
      const events = [];
      const createIfMissing = db.authorityLinkSuggestionsAsync.createIfMissing.bind(db.authorityLinkSuggestionsAsync);
      jest.spyOn(db.authorityLinkSuggestionsAsync, 'createIfMissing').mockImplementation(async (...args) => {
        events.push('suggest');
        return createIfMissing(...args);
      });
      const updateProgress = db.authoritySuggestionJobsAsync.updateProgress.bind(db.authoritySuggestionJobsAsync);
      jest.spyOn(db.authoritySuggestionJobsAsync, 'updateProgress').mockImplementation(async (...args) => {
        events.push('progress');
        return updateProgress(...args);
      });

      const job = await runJob(collectionId);

      expect(job.status).toBe('done');
      expect(events.filter((e) => e === 'suggest')).toHaveLength(PAIRS);
      const firstSuggest = events.indexOf('suggest');
      const lastSuggest = events.lastIndexOf('suggest');
      expect(events.slice(firstSuggest, lastSuggest)).toContain('progress');
    }, 120_000);
  });

  // Review R-06: each cluster is written in one transaction, so a cluster is
  // never half linked; the transient retry wraps the whole cluster (NFR7,
  // FR1.3, FR9.1).
  describe('one transaction per cluster (review R-06)', () => {
    async function seedCluster(label, name) {
      const collectionId = await makeCollection(`Flap cluster tx ${label}`);
      const ids = [];
      for (let i = 0; i < 3; i += 1) ids.push(await seed(collectionId, name));
      const other = Number(await makeAuthority(`${name} (elsewhere)`));
      const pendingId = Number((await db.runAsync(`
        INSERT INTO authority_link_suggestions (entity_id, suggested_authority_id, confidence, match_method, status)
        VALUES (?, ?, 0.8, 'embedding', 'pending')
      `, [ids[0], other])).lastInsertRowid);
      return { collectionId, ids, pendingId };
    }

    function failThirdLinkWrite(makeError, { once }) {
      let calls = 0;
      const original = db.entitiesAsync.linkAuthorityIfUnset.bind(db.entitiesAsync);
      jest.spyOn(db.entitiesAsync, 'linkAuthorityIfUnset').mockImplementation(async (...args) => {
        calls += 1;
        if (calls === 3 || (!once && calls > 3)) throw makeError();
        return original(...args);
      });
    }

    async function changeCount(ids) {
      return Number((await db.getAsync(
        `SELECT COUNT(*) AS n FROM entity_changes WHERE field = 'authority_id' AND entity_id IN (${ids.map(() => '?').join(', ')})`, ids
      )).n);
    }

    it('a permanent failure on the third member leaves none of the cluster\'s writes', async () => {
      const { collectionId, ids, pendingId } = await seedCluster('permanent', 'Quill Ambersley');
      failThirdLinkWrite(() => new Error('constraint failed'), { once: false });

      const job = await runJob(collectionId);

      expect(job.status).toBe('failed');
      for (const id of ids) {
        expect(await authorityOf(id)).toBeNull();
        expect(await writeCount(id)).toBe(0);
      }
      expect(await changeCount(ids)).toBe(0);
      expect((await db.getAsync('SELECT status FROM authority_link_suggestions WHERE id = ?', [pendingId])).status).toBe('pending');
      expect(await db.allAsync("SELECT id FROM authorities WHERE canonical_name = 'Quill Ambersley'")).toHaveLength(0);
    });

    it('a transient failure on the third member is retried and the cluster commits whole', async () => {
      const { collectionId, ids, pendingId } = await seedCluster('transient', 'Rhea Calloway');
      failThirdLinkWrite(() => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), { once: true });

      const job = await runJob(collectionId);

      expect(job.status).toBe('done');
      const target = await authorityOf(ids[0]);
      expect(target).toBeTruthy();
      for (const id of ids) {
        expect(await authorityOf(id)).toBe(target);
        expect(await writeCount(id)).toBe(1);
      }
      expect(await changeCount(ids)).toBe(3);
      expect((await db.getAsync('SELECT status FROM authority_link_suggestions WHERE id = ?', [pendingId])).status).toBe('superseded');
      expect(await db.allAsync("SELECT id FROM authorities WHERE canonical_name = 'Rhea Calloway'")).toHaveLength(1);
      expect(progressOf(job)).toMatchObject({ links: 3, authoritiesCreated: 1 });
    }, 30_000);
  });

  it('progress and heartbeat are written while it runs (FR9.2)', async () => {
    const collectionId = await makeCollection('Flap progress');
    await seed(collectionId, 'Mae Corbinet');
    await seed(collectionId, 'Mae Corbinet');

    const job = await runJob(collectionId);

    expect(job.status).toBe('done');
    expect(job.heartbeat_at).toBeTruthy();
    expect(progressOf(job)).toMatchObject({ clustersPlanned: 1, clustersWritten: 1, links: 2 });
  });
});
