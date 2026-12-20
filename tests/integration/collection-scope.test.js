'use strict';

/**
 * Item-in-collection checks for the manage knowledge routes (#125, NFR1,
 * requirements Q4). One check per kind, answered by one SQL query through
 * `document_collections`, against real sql.js through `initApp()`.
 *
 * Definitions (requirements "In the collection" / "Wholly in the
 * collection"): a citation is in C when its own document is in C; an entity
 * or suggestion when the entity has a citation from a document in C; a
 * phrase when an annotation of it sits in a document in C; an authority is
 * wholly in C when it has linked entities and every citation of every linked
 * entity (entity, relationship and date-expression citations) comes from a
 * document in C. A document in several collections counts for each
 * (docs/knowledge-graph-design.md "Multi-collection document consequence").
 */

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret-for-jest-only-32ch';
process.env.DISABLE_BACKGROUND_WORKER = '1';
process.env.DATABASE_DRIVER = 'sqljs';
process.env.STORAGE_DRIVER = 'local';

const { bootApp, seedWorkbench } = require('../helpers/manage-knowledge-fixture');

describe('collectionScopeAsync', () => {
  let db;
  let fx;
  let scope;
  let A;
  let B;

  beforeAll(async () => {
    ({ db } = await bootApp());
    fx = await seedWorkbench(db, { label: 'scope' });
    scope = db.collectionScopeAsync;
    A = fx.collectionA;
    B = fx.collectionB;
  }, 120_000);

  it('is wired on the db module', () => {
    expect(scope).toBeDefined();
  });

  describe('citationInCollection', () => {
    it('is true for a citation whose document is in the collection', async () => {
      const { citationId } = await fx.makeCitation({ doc: 'A' });
      expect(await scope.citationInCollection(citationId, A)).toBe(true);
    });
    it('is false for a citation whose document is only in another collection', async () => {
      const { citationId } = await fx.makeCitation({ doc: 'B' });
      expect(await scope.citationInCollection(citationId, A)).toBe(false);
    });
    it('is true for both collections of a multi-collection document', async () => {
      const { citationId } = await fx.makeCitation({ doc: 'AB' });
      expect(await scope.citationInCollection(citationId, A)).toBe(true);
      expect(await scope.citationInCollection(citationId, B)).toBe(true);
    });
    it('is false for a missing id', async () => {
      expect(await scope.citationInCollection(99999999, A)).toBe(false);
    });
    it('checks the citation\'s own document, not its entity\'s other citations', async () => {
      // The entity is also cited in A, but this citation's document is only in B.
      const { citationId, entityId } = await fx.makeCitation({ doc: 'B' });
      await fx.cite({ entityId, doc: 'A', status: 'approved' });
      expect(await scope.citationInCollection(citationId, A)).toBe(false);
    });
  });

  describe('entityInCollection', () => {
    it('is true / false / multi / missing', async () => {
      const a = await fx.makeCitation({ doc: 'A' });
      const b = await fx.makeCitation({ doc: 'B' });
      const ab = await fx.makeCitation({ doc: 'AB' });
      expect(await scope.entityInCollection(a.entityId, A)).toBe(true);
      expect(await scope.entityInCollection(b.entityId, A)).toBe(false);
      expect(await scope.entityInCollection(ab.entityId, A)).toBe(true);
      expect(await scope.entityInCollection(ab.entityId, B)).toBe(true);
      expect(await scope.entityInCollection(99999999, A)).toBe(false);
    });
  });

  describe('suggestionInCollection and filterSuggestionIdsInCollection', () => {
    it('is true / false / multi / missing', async () => {
      const a = await fx.makeSuggestion({ doc: 'A' });
      const b = await fx.makeSuggestion({ doc: 'B' });
      const ab = await fx.makeSuggestion({ doc: 'AB' });
      expect(await scope.suggestionInCollection(a.suggestionId, A)).toBe(true);
      expect(await scope.suggestionInCollection(b.suggestionId, A)).toBe(false);
      expect(await scope.suggestionInCollection(ab.suggestionId, A)).toBe(true);
      expect(await scope.suggestionInCollection(ab.suggestionId, B)).toBe(true);
      expect(await scope.suggestionInCollection(99999999, A)).toBe(false);
    });

    it('filters a list of ids down to the in-collection ones, keeping order', async () => {
      const a1 = await fx.makeSuggestion({ doc: 'A' });
      const b = await fx.makeSuggestion({ doc: 'B' });
      const a2 = await fx.makeSuggestion({ doc: 'AB' });
      const kept = await scope.filterSuggestionIdsInCollection([a2.suggestionId, b.suggestionId, 99999999, a1.suggestionId], A);
      expect(kept).toEqual([a2.suggestionId, a1.suggestionId]);
      expect(await scope.filterSuggestionIdsInCollection([], A)).toEqual([]);
    });
  });

  describe('phraseInCollection', () => {
    it('is true / false / multi / missing, through the shared normalizer', async () => {
      const inA = `Ferry Landing ${fx.next()}`;
      const inB = `Mill Pond ${fx.next()}`;
      const inAB = `Town Square ${fx.next()}`;
      await fx.makePhraseAnnotation(inA, 'A');
      await fx.makePhraseAnnotation(inB, 'B');
      await fx.makePhraseAnnotation(inAB, 'AB');
      const norm = db.normalizeSentimentPhrase;
      expect(await scope.phraseInCollection(norm(inA), A)).toBe(true);
      expect(await scope.phraseInCollection(norm(`  ${inA.toUpperCase()}.`), A)).toBe(true);
      expect(await scope.phraseInCollection(norm(inB), A)).toBe(false);
      expect(await scope.phraseInCollection(norm(inAB), A)).toBe(true);
      expect(await scope.phraseInCollection(norm(inAB), B)).toBe(true);
      expect(await scope.phraseInCollection('no such phrase anywhere', A)).toBe(false);
      expect(await scope.phraseInCollection('', A)).toBe(false);
    });
  });

  describe('authorityWhollyInCollection', () => {
    it('is true when every member citation is in the collection, including multi-collection documents', async () => {
      const { authorityId } = await fx.makeAuthorityWithMembers({ memberDocs: [['A'], ['AB']] });
      expect(await scope.authorityWhollyInCollection(authorityId, A)).toBe(true);
    });

    it('is false when one member citation is outside the collection', async () => {
      const { authorityId } = await fx.makeAuthorityWithMembers({ memberDocs: [['A'], ['A', 'B']] });
      expect(await scope.authorityWhollyInCollection(authorityId, A)).toBe(false);
    });

    it('is false for an authority with no linked entities', async () => {
      const authorityId = await fx.makeAuthority();
      expect(await scope.authorityWhollyInCollection(authorityId, A)).toBe(false);
    });

    it('is false for a missing authority', async () => {
      expect(await scope.authorityWhollyInCollection(99999999, A)).toBe(false);
    });

    it('is false when a member\'s relationship citation is outside the collection', async () => {
      const { authorityId, memberIds } = await fx.makeAuthorityWithMembers({ memberDocs: [['A']] });
      const other = await fx.makeEntity();
      const relationshipId = await db.relationshipsAsync.create({
        source_entity_id: other,
        target_entity_id: memberIds[0],
        relationship_type: 'corresponded_with',
        label: null,
        properties: {},
        confidence: 1
      });
      expect(await scope.authorityWhollyInCollection(authorityId, A)).toBe(true);
      await fx.cite({ relationshipId, doc: 'B', status: 'approved' });
      expect(await scope.authorityWhollyInCollection(authorityId, A)).toBe(false);
    });

    it('is false when a member\'s date-expression citation is outside the collection', async () => {
      const { authorityId, memberIds } = await fx.makeAuthorityWithMembers({ memberDocs: [['A']] });
      const dateExpressionId = await db.dateExpressionsAsync.create({
        entity_id: memberIds[0],
        label: 'born',
        earliest: '1815-12-10',
        latest: '1815-12-10',
        precision: 'day',
        qualifier: null,
        calendar: null
      });
      await fx.cite({ dateExpressionId, doc: 'B', status: 'approved' });
      expect(await scope.authorityWhollyInCollection(authorityId, A)).toBe(false);
    });

    it('is false when members exist but none is cited anywhere (fails closed)', async () => {
      const authorityId = await fx.makeAuthority();
      await fx.makeEntity({ authorityId });
      expect(await scope.authorityWhollyInCollection(authorityId, A)).toBe(false);
    });
  });

  it('answers false for a malformed collection id', async () => {
    const { citationId } = await fx.makeCitation({ doc: 'A' });
    expect(await scope.citationInCollection(citationId, null)).toBe(false);
    expect(await scope.citationInCollection(citationId, 'abc')).toBe(false);
    expect(await scope.citationInCollection(citationId, 0)).toBe(false);
  });
});
