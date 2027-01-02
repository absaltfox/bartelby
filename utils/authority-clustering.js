'use strict';

// Order-independent clustering for the authority suggestion job.
//
// The job used to walk candidate pairs one by one and write each pair's
// authority onto both entities, so an entity paired with differently named
// partners was relinked once per pair and ended wherever the last pair put it
// (intent 261230 "authority link flapping"). This module decides the whole run
// first: auto-approvable pairs become edges, the connected components of those
// edges become clusters, and a component whose names are not all compatible is
// split back to its exact-match groups. The worker then writes each entity at
// most once (FR1.1, FR1.3). Pure logic, no database access, so it can be
// tested without the app. Rules: docs/knowledge-graph-design.md "Authority
// Suggestion Jobs" and the FR4.1 table in the intent's requirements.

const { normalizeComparable, normalizeForMatching, stripHonorifics } = require('./entity-resolution');
const { STOPWORDS } = require('./authority-suggestion-pipeline');

// FR4.1a: honorific classes. Every other honorific that normalizeForMatching
// strips (dr, rev, capt, col, ...) is neutral. Plan Step 44 (v115 repair
// preview): the one female class held Mrs, Miss and Ms together, so the repair
// merged "Miss Pope" with "Mrs. Pope", who in this 19th-century corpus are
// often different women (a daughter and her mother). Married and unmarried
// female titles are now separate classes, and Ms and Madam, which say
// neither, make a name ambiguous (docs/knowledge-graph-design.md "Compatible
// names"). Review R-22 (plan Step 46): Lady is ambiguous too, not married. It
// titles a knight's or baronet's wife ("Lady Fisk") and also a peer's
// daughter, often unmarried ("Lady Mary Fisk"), so filing it as married merged
// "Lady X" with "Mrs X", who may be two women.
const MALE_HONORIFICS = new Set(['mr', 'master', 'sir']);
const FEMALE_MARRIED_HONORIFICS = new Set(['mrs', 'mme', 'madame']);
const FEMALE_UNMARRIED_HONORIFICS = new Set(['miss', 'mlle']);
const AMBIGUOUS_HONORIFICS = new Set(['ms', 'madam', 'lady']);

// The classes that never match one another (FR4.1a): a male, a married female
// and an unmarried female name are three classes.
const GENDERED_CLASSES = ['male', 'female-married', 'female-unmarried'];

function isHonorificToken(token) {
  return MALE_HONORIFICS.has(token)
    || FEMALE_MARRIED_HONORIFICS.has(token)
    || FEMALE_UNMARRIED_HONORIFICS.has(token)
    || AMBIGUOUS_HONORIFICS.has(token)
    || stripHonorifics([token]).length === 0;
}

function isGenderedClass(honorific) {
  return GENDERED_CLASSES.includes(honorific);
}

function tokensOf(text) {
  return normalizeComparable(text).split(' ').filter(Boolean);
}

/**
 * FR4.1a: the one honorific classifier, shared by the suggestion job
 * (namesCompatible) and the authority repair (utils/authority-repair.js
 * splitByHonorific), so the job never links what the repair would leave for a
 * curator (review R-17). Returns 'male', 'female-married' (Mrs, Mme,
 * Madame), 'female-unmarried' (Miss, Mlle), 'neutral', 'ambiguous' or
 * null (no honorific) (plan Step 44; Lady is ambiguous since review R-22).
 *
 * A title is the run of honorific tokens that starts the name or starts a
 * comma-separated part of it, so an inverted name ("Ward, Mrs.", "Smith, Sir
 * John", "Smith, John, Rev.") is read by the title after its comma. An
 * honorific elsewhere, without a comma before it ("Ward Mrs"), is not a title.
 *
 * `ambiguous` means a couple, and only a couple (review R-18, which narrowed
 * the R-12/R-17 rule that also caught "Rev. Dr. John Smith" and "Smith, Sir
 * John"): "and" or "&" next to an honorific ("Mr. and Mrs. Ward", "Dr & Mrs
 * Ward"), or titles holding both a male and a female honorific ("Mrs. Ward,
 * Mr."). Since plan Step 44 a name is also `ambiguous` when its titles hold
 * both a married and an unmarried female honorific ("Mrs. Miss Pope"), or a
 * Ms, Madam or Lady, which do not say whether the woman is married ("Ms
 * Pope", "Lady Mary Fisk"; review R-22).
 * Otherwise several titles take the gendered one when there is one
 * ("Sir John Ward, Esq." is male), else neutral ("Rev. Dr. John Smith")
 * (docs/knowledge-graph-design.md "Compatible names").
 */
function classifyHonorific(name) {
  // "&" is punctuation to normalizeComparable; read it as the word "and".
  const raw = String(name || '').replace(/&/g, ' and ');
  const tokens = tokensOf(raw);
  if (!tokens.length) return null;

  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] !== 'and') continue;
    if ((i > 0 && isHonorificToken(tokens[i - 1])) || (i + 1 < tokens.length && isHonorificToken(tokens[i + 1]))) {
      return 'ambiguous';
    }
  }

  const titles = [];
  for (const part of raw.split(',')) {
    for (const token of tokensOf(part)) {
      if (!isHonorificToken(token)) break;
      titles.push(token);
    }
  }
  if (titles.some((t) => AMBIGUOUS_HONORIFICS.has(t))) return 'ambiguous';
  const classes = [];
  if (titles.some((t) => MALE_HONORIFICS.has(t))) classes.push('male');
  if (titles.some((t) => FEMALE_MARRIED_HONORIFICS.has(t))) classes.push('female-married');
  if (titles.some((t) => FEMALE_UNMARRIED_HONORIFICS.has(t))) classes.push('female-unmarried');
  if (classes.length > 1) return 'ambiguous';
  if (classes.length === 1) return classes[0];
  if (titles.length) return 'neutral';
  return null;
}

// FR4.1a: two different gendered classes never match (plan Step 44: married
// against unmarried female is a mismatch, like male against female). A
// neutral or missing honorific matches any class.
function honorificsMismatch(left, right) {
  return isGenderedClass(left) && isGenderedClass(right) && left !== right;
}

// FR4.1b: a significant token has two or more letters and is not a pipeline
// stopword, so an initial ("R", "R.") does not count.
function countSignificantTokens(matchingName) {
  let count = 0;
  for (const token of matchingName.split(' ')) {
    if (!token || STOPWORDS.has(token)) continue;
    if (token.replace(/[^a-z]/g, '').length >= 2) count += 1;
  }
  return count;
}

function nameFeatures(name, entityType) {
  const matching = normalizeForMatching(name);
  return {
    entityType: String(entityType || ''),
    honorific: classifyHonorific(name),
    matching,
    significant: countSignificantTokens(matching),
    comparableTokens: normalizeComparable(name).split(' ').filter(Boolean)
  };
}

// FR4.1c: "San Francisco" against "San Francisco, California" — one token
// list is a leading prefix of a longer one.
function isLeadingPrefix(left, right) {
  if (left.length === right.length) return false;
  const shorter = left.length < right.length ? left : right;
  const longer = shorter === left ? right : left;
  for (let i = 0; i < shorter.length; i += 1) {
    if (shorter[i] !== longer[i]) return false;
  }
  return true;
}

function featuresCompatible(left, right) {
  if (left.entityType !== right.entityType) return false;
  // Review R-17, narrowed by R-18: an ambiguous name (a couple, or since plan
  // Steps 44 and 46 a Ms, Madam or Lady name) is
  // compatible with no name, not even an identical one, so a pair holding one
  // never auto-links through the exact or the embedding path; the job turns
  // it into a suggestion where an authority exists (FR4.3, FR3.4).
  if (left.honorific === 'ambiguous' || right.honorific === 'ambiguous') return false;
  if (honorificsMismatch(left.honorific, right.honorific)) return false;
  if (left.matching && left.matching === right.matching) return true;
  if (left.significant < 2 || right.significant < 2) return false;
  if (left.entityType === 'place' && isLeadingPrefix(left.comparableTokens, right.comparableTokens)) return false;
  return true;
}

/**
 * FR4.1 / FR1.1 step 2: two names are compatible when neither is ambiguous
 * (a couple, or a Ms, Madam or Lady name; review R-17, R-18, R-22), they
 * have no honorific
 * mismatch and, unless they are an exact normalized match, each has two or
 * more significant tokens and (places only) neither is a leading-prefix
 * qualifier of the other.
 */
function namesCompatible(nameA, nameB, entityType) {
  return featuresCompatible(nameFeatures(nameA, entityType), nameFeatures(nameB, entityType));
}

function pairKey(a, b) {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

// Lower entity id first, so the same pair visited in either order gives the
// same output (NFR1).
function orient(pair) {
  if (pair.entityA.id <= pair.entityB.id) return { ...pair };
  return { ...pair, entityA: pair.entityB, entityB: pair.entityA };
}

function comparePairs(left, right) {
  return (left.entityA.id - right.entityA.id) || (left.entityB.id - right.entityB.id);
}

function makeUnionFind() {
  const parent = new Map();
  function find(id) {
    if (!parent.has(id)) parent.set(id, id);
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root);
    let node = id;
    while (parent.get(node) !== root) {
      const next = parent.get(node);
      parent.set(node, root);
      node = next;
    }
    return root;
  }
  function union(a, b) {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    // The lower id is the root, so components are keyed deterministically.
    if (ra < rb) parent.set(rb, ra); else parent.set(ra, rb);
  }
  return { find, union };
}

function groupBy(ids, find) {
  const groups = new Map();
  for (const id of ids) {
    const root = find(id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(id);
  }
  return [...groups.values()].map((group) => group.sort((a, b) => a - b));
}

function allCompatible(ids, featuresById) {
  for (let i = 0; i < ids.length; i += 1) {
    const left = featuresById.get(ids[i]);
    for (let j = i + 1; j < ids.length; j += 1) {
      if (!featuresCompatible(left, featuresById.get(ids[j]))) return false;
    }
  }
  return true;
}

function dedupeSorted(pairs) {
  const out = [];
  const seen = new Set();
  for (const pair of pairs.sort(comparePairs)) {
    const key = pairKey(pair.entityA.id, pair.entityB.id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(pair);
  }
  return out;
}

/**
 * FR1.1: build the run's clusters from its auto-approvable edges.
 *
 * edges: [{ entityA, entityB, method: 'exact' | 'embedding', similarity }]
 * suggestOnly: pairs already decided as suggest-only; passed through.
 *
 * Returns { clusters, suggestOnly, splits, splitComponentCount, unlinkedBySplitCount }.
 * splits: [{ memberIds, unlinkedIds }], one per split component, for the job log.
 * clusters: [{ members, edges }] with two or more members, sorted by lowest
 * member id. A component holding an incompatible pair of names is split to
 * the components of its exact edges; an embedding edge that joined two of
 * them becomes suggest-only (FR4.2, FR4.3). An exact group that still holds
 * an incompatible pair ("Mr Fisk" ~ "Fisk" ~ "Mrs Fisk") links nobody, so
 * A~B and B~C never link an incompatible A and C.
 */
function buildClusters({ edges = [], suggestOnly = [] } = {}) {
  const oriented = edges
    .filter((e) => e && e.entityA && e.entityB && e.entityA.id !== e.entityB.id)
    .map(orient)
    .sort(comparePairs);

  const entityById = new Map();
  const featuresById = new Map();
  const uf = makeUnionFind();
  for (const e of oriented) {
    for (const member of [e.entityA, e.entityB]) {
      if (!entityById.has(member.id)) {
        entityById.set(member.id, member);
        featuresById.set(member.id, nameFeatures(member.canonical_name, member.entity_type));
      }
    }
    uf.union(e.entityA.id, e.entityB.id);
  }

  const edgesByRoot = new Map();
  for (const e of oriented) {
    const root = uf.find(e.entityA.id);
    if (!edgesByRoot.has(root)) edgesByRoot.set(root, []);
    edgesByRoot.get(root).push(e);
  }

  const clusters = [];
  const moved = [];
  const splits = [];
  let splitComponentCount = 0;
  let unlinkedBySplitCount = 0;

  const components = groupBy([...entityById.keys()], uf.find).sort((a, b) => a[0] - b[0]);
  for (const ids of components) {
    const componentEdges = edgesByRoot.get(uf.find(ids[0])) || [];
    if (allCompatible(ids, featuresById)) {
      clusters.push({ members: ids.map((id) => entityById.get(id)), edges: componentEdges });
      continue;
    }

    splitComponentCount += 1;
    const exactUf = makeUnionFind();
    for (const id of ids) exactUf.find(id);
    for (const e of componentEdges) {
      if (e.method === 'exact') exactUf.union(e.entityA.id, e.entityB.id);
    }
    const clusterOf = new Map();
    for (const group of groupBy(ids, exactUf.find)) {
      if (group.length < 2 || !allCompatible(group, featuresById)) continue;
      for (const id of group) clusterOf.set(id, group[0]);
      clusters.push({ members: group.map((id) => entityById.get(id)), edges: [] });
    }
    for (const e of componentEdges) {
      const left = clusterOf.get(e.entityA.id);
      if (left !== undefined && left === clusterOf.get(e.entityB.id)) {
        clusters.find((c) => c.members[0].id === left).edges.push(e);
      } else {
        moved.push(e);
      }
    }
    const unlinkedIds = ids.filter((id) => !clusterOf.has(id));
    unlinkedBySplitCount += unlinkedIds.length;
    splits.push({ memberIds: ids, unlinkedIds });
  }

  clusters.sort((a, b) => a.members[0].id - b.members[0].id);
  return {
    clusters,
    suggestOnly: dedupeSorted([...suggestOnly.filter((p) => p && p.entityA && p.entityB).map(orient), ...moved]),
    splits,
    splitComponentCount,
    unlinkedBySplitCount
  };
}

function normalizedAuthorityKey(authorityType, canonicalName) {
  return `${String(authorityType || '')}\u0000${normalizeForMatching(canonicalName)}`;
}

/**
 * FR3.3 survivor rule: most linked entities, ties to the lowest id.
 */
function pickSurvivor(authorities = []) {
  let best = null;
  for (const a of authorities) {
    const count = Number(a.member_count || 0);
    if (
      !best
      || count > Number(best.member_count || 0)
      || (count === Number(best.member_count || 0) && Number(a.id) < Number(best.id))
    ) {
      best = a;
    }
  }
  return best;
}

function linkedAuthorityOf(member, linkedAuthorityByEntity) {
  const value = linkedAuthorityByEntity && linkedAuthorityByEntity.has(member.id)
    ? linkedAuthorityByEntity.get(member.id)
    : member.authority_id;
  const id = Number(value);
  // A stored 0 is not a link (NFR3, FR7).
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * FR1.2: one target per cluster, in this order:
 *   (a) the single authority already linked to members (two or more: conflict, FR2.3);
 *   (b) an existing same-type authority whose normalized name equals a member's,
 *       by the survivor rule (FR3.1-FR3.3);
 *   (c) a new authority named from the most frequent canonical name, ties to
 *       the canonical name of the lowest entity id.
 *
 * authoritiesByNormalizedName: Map normalizedAuthorityKey → [{ id, member_count, ... }].
 */
function chooseClusterTarget(cluster, { linkedAuthorityByEntity = null, authoritiesByNormalizedName = new Map() } = {}) {
  const members = [...cluster.members].sort((a, b) => a.id - b.id);
  const authorityType = members[0].entity_type;

  const linked = new Set();
  for (const member of members) {
    const id = linkedAuthorityOf(member, linkedAuthorityByEntity);
    if (id) linked.add(id);
  }
  if (linked.size > 1) {
    return { kind: 'conflict', authorityIds: [...linked].sort((a, b) => a - b) };
  }
  if (linked.size === 1) {
    return { kind: 'existing', authorityId: [...linked][0], reason: 'linked' };
  }

  const candidates = new Map();
  for (const member of members) {
    const matches = authoritiesByNormalizedName.get(normalizedAuthorityKey(authorityType, member.canonical_name)) || [];
    for (const a of matches) {
      if (a.authority_type !== undefined && a.authority_type !== authorityType) continue;
      candidates.set(Number(a.id), a);
    }
  }
  if (candidates.size > 0) {
    const survivor = pickSurvivor([...candidates.values()]);
    return {
      kind: 'existing',
      authorityId: Number(survivor.id),
      reason: 'normalized_name',
      duplicateIds: [...candidates.keys()].filter((id) => id !== Number(survivor.id)).sort((a, b) => a - b)
    };
  }

  const frequency = new Map();
  for (const member of members) {
    const name = member.canonical_name;
    if (!frequency.has(name)) frequency.set(name, { count: 0, firstId: member.id });
    frequency.get(name).count += 1;
  }
  let chosen = null;
  for (const [name, info] of frequency) {
    if (!chosen || info.count > chosen.count || (info.count === chosen.count && info.firstId < chosen.firstId)) {
      chosen = { name, ...info };
    }
  }
  return { kind: 'create', authorityType, canonicalName: chosen.name };
}

module.exports = {
  classifyHonorific,
  namesCompatible,
  buildClusters,
  chooseClusterTarget,
  pickSurvivor,
  normalizedAuthorityKey
};
