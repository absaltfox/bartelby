'use strict';

// Regression tests for authority link flapping (intent 261230): the
// order-independent clustering and the compatible-name rule that replace the
// pair-by-pair overwrite in utils/worker-authority-suggestion.js. Requirement
// IDs are from the intent's requirements.md; the behaviour is documented in
// docs/knowledge-graph-design.md "Authority Suggestion Jobs".

const {
  classifyHonorific,
  namesCompatible,
  buildClusters,
  chooseClusterTarget,
  pickSurvivor,
  normalizedAuthorityKey
} = require('../../utils/authority-clustering');

function entity(id, canonicalName, entityType = 'person', authorityId = null) {
  return { id, canonical_name: canonicalName, entity_type: entityType, authority_id: authorityId };
}

function edge(a, b, method = 'embedding', similarity = 0.95) {
  return { entityA: a, entityB: b, method, similarity };
}

function pairIds(pairs) {
  return pairs.map((p) => [p.entityA.id, p.entityB.id]);
}

describe('classifyHonorific (FR4.1a)', () => {
  // Plan Step 44 (v115 repair preview): the single `female` class held Mrs,
  // Miss and Ms together, so the repair merged "Miss Pope" with "Mrs. Pope",
  // who in this corpus are often different women (a daughter and her
  // mother). The female rows below expected `female` and were changed on
  // purpose: Mrs, Mme and Madame are `female-married`; Miss and Mlle
  // `female-unmarried`; Ms and Madam say neither and are `ambiguous`.
  // Review R-22 (plan Step 46): "Lady Fisk" was pinned `female-married` under
  // Step 44 and is changed on purpose to `ambiguous`. In a 19th-century corpus
  // "Lady" is a knight's or baronet's wife ("Lady Fisk") or a peer's daughter,
  // often unmarried ("Lady Mary Fisk"), so it does not say which.
  it.each([
    ['Mr Royal Fisk', 'male'],
    ['Mr. Jessop', 'male'],
    ['MASTER Tom Fisk', 'male'],
    ['Sir John Fisk', 'male'],
    ['Mrs Royal Fisk', 'female-married'],
    ['Miss Fisk', 'female-unmarried'],
    ['Ms. Fisk', 'ambiguous'],
    ['Madame Fisk', 'female-married'],
    ['Mme Fisk', 'female-married'],
    ['Mlle. Fisk', 'female-unmarried'],
    ['Lady Fisk', 'ambiguous'],
    ['Lady Mary Fisk', 'ambiguous'],
    ['Fisk, Lady', 'ambiguous'],
    ['Madam Fisk', 'ambiguous'],
    ['Dr. Fisk', 'neutral'],
    ['Capt Fisk', 'neutral'],
    ['Royal Fisk', null]
  ])('%s is %s', (name, expected) => {
    expect(classifyHonorific(name)).toBe(expected);
  });

  // Review R-17 (plan Step 38) made this the one classifier for the suggestion
  // job and the repair. Review R-18 (plan Step 40) narrowed its `ambiguous`
  // class to real couples: "and" or "&" next to an honorific, or a male and a
  // female honorific in one name. R-17 had classed any name with two
  // honorifics or an honorific after a comma as ambiguous, which caught common
  // catalogue forms such as "Rev. Dr. John Smith" and "Smith, Sir John".
  it.each([
    ['Mr. and Mrs. Ward', 'ambiguous'],
    ['Mr & Mrs Ward', 'ambiguous'],
    ['Mr & Mrs Tarrant', 'ambiguous'],
    ['Mrs. and Mr. Ward', 'ambiguous'],
    ['Dr. and Mrs. Smith', 'ambiguous'],
    ['Mrs. Ward, Mr.', 'ambiguous']
  ])('classes a couple as ambiguous: %s is %s (review R-18)', (name, expected) => {
    expect(classifyHonorific(name)).toBe(expected);
  });

  // Review R-18: an inverted name takes the class of its title after the
  // comma. "Ward, Mrs.", "Ward, Mr.", "Ward, Dr." and "Sir John Ward, Esq."
  // were pinned `ambiguous` under R-17; they are changed on purpose. Plan
  // Step 44 changed "Ward, Mrs." from `female` to `female-married`, on purpose.
  it.each([
    ['Ward, Mrs.', 'female-married'],
    ['Pope, Miss', 'female-unmarried'],
    ['Pope, Ms.', 'ambiguous'],
    ['Ward, Mr.', 'male'],
    ['Smith, Sir John', 'male'],
    ['Jane Doe, Dr.', 'neutral'],
    ['Smith, John, Rev.', 'neutral'],
    ['Ward, Dr.', 'neutral']
  ])('an inverted name takes the class of its title: %s is %s (review R-18)', (name, expected) => {
    expect(classifyHonorific(name)).toBe(expected);
  });

  // Review R-18: several titles that do not conflict take the gendered one
  // when there is one, else neutral. Plan Step 44 changed "Dr. Mrs. Ward"
  // from `female` to `female-married`, on purpose.
  it.each([
    ['Rev. Dr. John Smith', 'neutral'],
    ['Sir John Ward, Esq.', 'male'],
    ['Dr. Mrs. Ward', 'female-married'],
    ['Dr. Miss Ward', 'female-unmarried']
  ])('non-conflicting titles: %s is %s (review R-18)', (name, expected) => {
    expect(classifyHonorific(name)).toBe(expected);
  });

  // Plan Step 44: titles that disagree on married and unmarried, or that
  // include Ms or Madam, do not say which woman is meant.
  it.each([
    ['Mrs. Miss Pope', 'ambiguous'],
    ['Pope, Mrs., Miss', 'ambiguous'],
    ['Dr. Ms. Pope', 'ambiguous'],
    ['Miss & Mrs Pope', 'ambiguous']
  ])('conflicting female titles: %s is %s (plan Step 44)', (name, expected) => {
    expect(classifyHonorific(name)).toBe(expected);
  });

  it.each([
    ['Ward', null],
    ['Ward Mrs', null],
    ['Ward, Royal', null],
    ['Mrs. Ward', 'female-married'],
    ['Mr. Ward and Sons', 'male']
  ])('a single leading honorific, or none, keeps its class: %s is %s (review R-17, R-18)', (name, expected) => {
    expect(classifyHonorific(name)).toBe(expected);
  });
});

// Review R-17: an `ambiguous` name (since R-18, a couple) is compatible with no
// other name, so a pair that includes one never auto-links, through the exact
// or the embedding path (FR4.1a, FR4.4); the job makes it a suggestion instead
// (FR4.3, FR3.4). Under R-17 ['Ward, Mrs.', 'Ward'] and
// ['Ward, Mrs.', 'Ward, Mrs.'] were pinned here as incompatible; R-18 classes
// "Ward, Mrs." female, so they moved, on purpose, to the compatible cases below.
describe('namesCompatible: ambiguous names (review R-17, R-18)', () => {
  it.each([
    ['Mr & Mrs Ward', 'Mr Ward'],
    ['Mr & Mrs Ward', 'Mrs Ward'],
    ['Mr & Mrs Ward', 'Ward'],
    ['Mr & Mrs Ward', 'Dr Ward'],
    ['Ward, Mrs.', 'Mr Ward'],
    ['Ward, Mrs.', 'Mr. Ward'],
    ['Mr. and Mrs. Royal Fisk', 'Royal Fisk'],
    ['Mr & Mrs Ward', 'Mr & Mrs Ward']
  ])('"%s" vs "%s" is not compatible', (a, b) => {
    expect(namesCompatible(a, b, 'person')).toBe(false);
    expect(namesCompatible(b, a, 'person')).toBe(false);
  });

  // Review R-18: titled names that are not couples behave like any other
  // name, so identical ones link again.
  it.each([
    ['Rev. Dr. John Smith', 'Rev. Dr. John Smith'],
    ['Ward, Mrs.', 'Mrs. Ward'],
    ['Ward, Mrs.', 'Ward'],
    ['Ward, Mrs.', 'Ward, Mrs.'],
    ['Jane Doe, Dr.', 'Dr. Jane Doe']
  ])('"%s" vs "%s" is compatible (review R-18)', (a, b) => {
    expect(namesCompatible(a, b, 'person')).toBe(true);
    expect(namesCompatible(b, a, 'person')).toBe(true);
  });

  it('a pair of ordinary names is unchanged', () => {
    expect(namesCompatible('Mr Ward', 'Mr. Ward', 'person')).toBe(true);
    expect(namesCompatible('Mrs. Ward', 'Ward', 'person')).toBe(true);
    expect(namesCompatible('Mr Ward', 'Mrs Ward', 'person')).toBe(false);
  });

  it('an ambiguous member splits a component that would otherwise link', () => {
    const a = entity(1, 'Royal Fisk');
    const b = entity(2, 'Mr. and Mrs. Royal Fisk');
    const c = entity(3, 'Royal Fisk');
    const result = buildClusters({ edges: [edge(a, b, 'embedding'), edge(a, c, 'exact')] });
    expect(result.clusters.map((cl) => cl.members.map((m) => m.id))).toEqual([[1, 3]]);
    expect(pairIds(result.suggestOnly)).toEqual([[1, 2]]);
  });
});

// Plan Step 44 (v115 repair preview): Miss and Mrs forms of one surname are
// often a daughter and her mother in this corpus, so a married and an
// unmarried female name are different classes, like male against female;
// a name titled Ms or Madam says neither and is ambiguous, compatible with
// nothing (FR4.1a, FR4.4; docs/knowledge-graph-design.md "Compatible names").
describe('namesCompatible: married and unmarried female names (plan Step 44)', () => {
  it.each([
    ['Miss Fisk', 'Mrs Fisk'],
    ['Miss Adela Fisk', 'Mrs. Adela M. Fisk'],
    ['Mlle. Fisk', 'Mme Fisk'],
    ['Miss Fisk', 'Lady Fisk'],
    ['Pope, Miss', 'Mrs. Pope'],
    ['Miss Pope', 'Mr Pope'],
    ['Mrs Pope', 'Mr Pope'],
    ['Ms Pope', 'Ms Pope'],
    ['Ms Pope', 'Mrs Pope'],
    ['Ms Pope', 'Miss Pope'],
    ['Ms. Adela Pope', 'Adela Pope'],
    ['Madam Pope', 'Madam Pope'],
    // Review R-22 (plan Step 46): a Lady name is ambiguous, so it never
    // matches a Mrs, a Miss or another Lady name, not even an identical one.
    ['Lady Fisk', 'Mrs Fisk'],
    ['Lady Fisk', 'Mrs. Fisk'],
    ['Lady Fisk', 'Lady Fisk'],
    ['Lady Mary Fisk', 'Lady Mary Fisk'],
    ['Lady Mary Fisk', 'Mrs. Mary M. Fisk'],
    ['Lady Fisk', 'Fisk']
  ])('"%s" vs "%s" is not compatible', (a, b) => {
    expect(namesCompatible(a, b, 'person')).toBe(false);
    expect(namesCompatible(b, a, 'person')).toBe(false);
  });

  it.each([
    ['Miss Pope', 'Miss Pope'],
    ['Miss Pope', 'Pope, Miss'],
    ['Mrs. Pope', 'Mrs Pope'],
    // normalizeForMatching does not strip "mme", so this is a non-exact
    // pair and each side needs two significant tokens (FR4.1b).
    ['Mme Adela Pope', 'Mrs Adela Pope'],
    // Review R-22 (plan Step 46): Madame stays married when Lady leaves.
    ['Madame Adela Pope', 'Mrs Adela Pope'],
    ['Miss Pope', 'Pope'],
    ['Dr Adela Pope', 'Miss Adela Pope']
  ])('"%s" vs "%s" is compatible', (a, b) => {
    expect(namesCompatible(a, b, 'person')).toBe(true);
    expect(namesCompatible(b, a, 'person')).toBe(true);
  });

  it('a Miss and a Mrs name bridged by an untitled name link nobody', () => {
    const miss = entity(1, 'Miss Royal Fisk');
    const bare = entity(2, 'Royal Fisk');
    const mrs = entity(3, 'Mrs Royal Fisk');
    const result = buildClusters({ edges: [edge(miss, bare, 'exact'), edge(bare, mrs, 'exact')] });
    expect(result.clusters).toEqual([]);
    expect(result.unlinkedBySplitCount).toBe(3);
  });
});

describe('namesCompatible: FR4.1 examples table', () => {
  it.each([
    ['person', 'Mr Fisk', 'Mrs Fisk', false],
    ['person', 'Mr. Jessop', 'Jessop', true],
    ['person', 'Royal Fisk', 'Royal M. Fisk', true],
    ['person', 'Fisk', 'Royal Fisk', false],
    ['person', 'R. Fisk', 'Royal Fisk', false],
    ['place', 'San Francisco', 'San Francisco, California', false],
    ['place', 'Victoria', 'Victoria, Vancouver Island', false],
    ['place', 'New Westminster', 'New Westminster', true]
  ])('%s: "%s" vs "%s" is compatible=%s', (type, a, b, expected) => {
    expect(namesCompatible(a, b, type)).toBe(expected);
    expect(namesCompatible(b, a, type)).toBe(expected);
  });

  it('a neutral honorific matches a gendered one (FR4.1a)', () => {
    expect(namesCompatible('Dr Royal Fisk', 'Mrs Royal Fisk', 'person')).toBe(true);
  });

  it('the place-qualifier rule applies to places only (FR4.1c)', () => {
    expect(namesCompatible('John Fisk', 'John Fisk Smith', 'person')).toBe(true);
    expect(namesCompatible('John Fisk', 'John Fisk Smith', 'place')).toBe(false);
  });
});

describe('buildClusters (FR1.1, FR4.2, NFR1)', () => {
  it('FR1.1 example: Mr Royal Fisk / Royal M. Fisk / Mrs Royal Fisk are not linked, in either order', () => {
    const a = entity(1, 'Mr Royal Fisk');
    const b = entity(2, 'Royal M. Fisk');
    const c = entity(3, 'Mrs Royal Fisk');

    const forward = buildClusters({ edges: [edge(a, b), edge(b, c)] });
    const backward = buildClusters({ edges: [edge(c, b), edge(b, a)] });

    expect(forward.clusters).toEqual([]);
    expect(pairIds(forward.suggestOnly)).toEqual([[1, 2], [2, 3]]);
    expect(forward.splitComponentCount).toBe(1);
    expect(forward.unlinkedBySplitCount).toBe(3);
    expect(backward).toEqual(forward);
  });

  it('a compatible component forms one cluster', () => {
    const a = entity(10, 'Royal Fisk');
    const b = entity(11, 'Royal M. Fisk');
    const c = entity(12, 'Mr Royal Fisk');
    const result = buildClusters({ edges: [edge(b, c, 'embedding'), edge(a, c, 'exact')] });
    expect(result.clusters).toHaveLength(1);
    expect(result.clusters[0].members.map((m) => m.id)).toEqual([10, 11, 12]);
    expect(result.suggestOnly).toEqual([]);
    expect(result.splitComponentCount).toBe(0);
  });

  it('an exact-only split keeps the exact groups and suggests the bridge', () => {
    // 20~21 exact, 22~23 exact, 21~22 embedding bridge; 20 and 23 are an
    // incompatible pair (one significant token against a qualified place).
    const p20 = entity(20, 'Victoria', 'place');
    const p21 = entity(21, 'victoria', 'place');
    const p22 = entity(22, 'Victoria, Vancouver Island', 'place');
    const p23 = entity(23, 'Victoria Vancouver Island', 'place');
    const result = buildClusters({
      edges: [edge(p20, p21, 'exact'), edge(p22, p23, 'exact'), edge(p21, p22, 'embedding')]
    });
    expect(result.clusters.map((c) => c.members.map((m) => m.id))).toEqual([[20, 21], [22, 23]]);
    expect(pairIds(result.suggestOnly)).toEqual([[21, 22]]);
    expect(result.splitComponentCount).toBe(1);
    expect(result.unlinkedBySplitCount).toBe(0);
  });

  it('keeps input suggest-only pairs and sorts clusters by lowest member id', () => {
    const a = entity(40, 'Royal Fisk');
    const b = entity(41, 'Royal Fisk');
    const c = entity(30, 'John Smith');
    const d = entity(31, 'John Smith');
    const e = entity(50, 'Jane Doe');
    const result = buildClusters({
      edges: [edge(a, b, 'exact'), edge(c, d, 'exact')],
      suggestOnly: [edge(e, a, 'embedding', 0.8)]
    });
    expect(result.clusters.map((cl) => cl.members[0].id)).toEqual([30, 40]);
    expect(pairIds(result.suggestOnly)).toEqual([[40, 50]]);
  });
});

describe('chooseClusterTarget (FR1.2, FR2.3, FR3.3)', () => {
  const authority = (id, name, memberCount, type = 'person') => ({
    id, canonical_name: name, authority_type: type, member_count: memberCount
  });

  function index(authorities) {
    const map = new Map();
    for (const a of authorities) {
      const key = normalizedAuthorityKey(a.authority_type, a.canonical_name);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(a);
    }
    return map;
  }

  it('the single linked authority wins (FR1.2a)', () => {
    const cluster = { members: [entity(1, 'Royal Fisk', 'person', 7), entity(2, 'Royal Fisk')] };
    const target = chooseClusterTarget(cluster, {
      authoritiesByNormalizedName: index([authority(3, 'Royal Fisk', 99)])
    });
    expect(target).toMatchObject({ kind: 'existing', authorityId: 7, reason: 'linked' });
  });

  it('two linked authorities give a conflicting cluster (FR2.3)', () => {
    const cluster = {
      members: [entity(1, 'Royal Fisk', 'person', 9), entity(2, 'Royal Fisk', 'person', 4), entity(3, 'Royal Fisk')]
    };
    expect(chooseClusterTarget(cluster, { authoritiesByNormalizedName: new Map() }))
      .toEqual({ kind: 'conflict', authorityIds: [4, 9] });
  });

  it('a normalized-name match uses the survivor rule (FR1.2b, FR3.3)', () => {
    const cluster = { members: [entity(1, 'R Fisk'), entity(2, 'R. Fisk')] };
    const authorities = [authority(8, 'R. Fisk', 2), authority(5, 'R Fisk', 2), authority(6, 'r fisk', 1)];
    const target = chooseClusterTarget(cluster, { authoritiesByNormalizedName: index(authorities) });
    expect(target).toEqual({ kind: 'existing', authorityId: 5, reason: 'normalized_name', duplicateIds: [6, 8] });
  });

  it('ignores an authority of another type', () => {
    const cluster = { members: [entity(1, 'Victoria', 'place'), entity(2, 'Victoria', 'place')] };
    const target = chooseClusterTarget(cluster, {
      authoritiesByNormalizedName: index([authority(3, 'Victoria', 5, 'person')])
    });
    expect(target.kind).toBe('create');
  });

  it('names a new authority from the most frequent canonical name (FR1.2c)', () => {
    const cluster = { members: [entity(3, 'Royal M. Fisk'), entity(5, 'Royal Fisk'), entity(9, 'Royal Fisk')] };
    expect(chooseClusterTarget(cluster, { authoritiesByNormalizedName: new Map() }))
      .toEqual({ kind: 'create', authorityType: 'person', canonicalName: 'Royal Fisk' });
  });

  it('breaks a frequency tie by the lowest entity id (FR1.2c)', () => {
    const cluster = { members: [entity(4, 'Royal Fisk'), entity(2, 'Royal M. Fisk')] };
    expect(chooseClusterTarget(cluster, { authoritiesByNormalizedName: new Map() }).canonicalName)
      .toBe('Royal M. Fisk');
  });

  it('pickSurvivor: most members, then lowest id (FR3.3)', () => {
    expect(pickSurvivor([authority(4, 'x', 1), authority(2, 'x', 3), authority(3, 'x', 3)]).id).toBe(2);
    expect(pickSurvivor([])).toBeNull();
  });
});

describe('NFR7: compatibility check on a 2,000-member component', () => {
  it('clusters a generated 2,000-member compatible component in under 5 seconds', () => {
    // Distinct place names (so every pair goes through the full FR4.1b/c
    // check, not the exact-match shortcut), chained by embedding edges.
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    const word = (i) => letters[Math.floor(i / 676) % 26] + letters[Math.floor(i / 26) % 26] + letters[i % 26];
    const members = [];
    for (let i = 0; i < 2000; i += 1) {
      members.push(entity(i + 1, `Royal Fisk ${word(i)}`, 'place'));
    }
    const edges = [];
    for (let i = 1; i < members.length; i += 1) edges.push(edge(members[i - 1], members[i]));

    const started = Date.now();
    const result = buildClusters({ edges });
    const elapsed = Date.now() - started;

    expect(result.clusters).toHaveLength(1);
    expect(result.clusters[0].members).toHaveLength(2000);
    expect(elapsed).toBeLessThan(5000);
  });
});
