'use strict';

/**
 * Regression tests for #126: the manage review queue renders real cards
 * (FR2), shows a query failure as an error rather than the empty state
 * (FR3), and carries the live-message region and preview modal the page
 * script needs (FR4.1; docs/ui-template-standards.md "Evidence preview
 * modal").
 */

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret-for-jest-only-32ch';
process.env.DISABLE_BACKGROUND_WORKER = '1';
process.env.DATABASE_DRIVER = 'sqljs';
process.env.STORAGE_DRIVER = 'local';
process.env.BOOTSTRAP_ADMIN_TOKEN = 'test-bootstrap-token-for-jest';

const cheerio = require('cheerio');
const { bootApp, seedWorkbench, loginAgent } = require('../helpers/manage-knowledge-fixture');

describe('manage review queue cards (#126)', () => {
  let db;
  let fx;
  let managerA;
  let entityCitation;
  let relationshipCitation;

  const queueUrl = () => `/manage/collections/${fx.collectionA}/knowledge/review-extractions`;

  beforeAll(async () => {
    ({ db } = await bootApp());
    const { app } = require('../../server');
    fx = await seedWorkbench(db, { label: 'cards' });
    const mA = await fx.makeUser('mgr-a', [[fx.collectionA, 'manager']]);
    managerA = await loginAgent(app, mA.username);
    entityCitation = await fx.makeCitation({ doc: 'A' });
    relationshipCitation = await fx.makeRelationshipCitation({ doc: 'A' });
  }, 120_000);

  it('shows the claim title, kind label, status badge and passage text for an entity citation', async () => {
    const res = await managerA.get(queueUrl());
    expect(res.status).toBe(200);
    const $ = cheerio.load(res.text);
    const card = $(`[data-review-card][data-citation-id="${entityCitation.citationId}"]`);
    expect(card.length).toBe(1);
    expect(card.find('.review-card-chip').first().text().trim()).toBe('Entity');
    expect(card.find('.review-extraction-claim h3').text().trim()).toBe(`Person: ${entityCitation.name}`);
    expect(card.find('.status-badge').first().text().trim()).toBe('Pending');
    expect(card.find('blockquote.graph-citation-quote').text()).toContain(entityCitation.name);
    expect(card.text()).not.toContain('No passage text was captured');
    // The preview trigger is rendered and points at the manage preview route.
    const trigger = card.find('[data-review-preview-trigger]');
    expect(trigger.length).toBe(1);
    expect(trigger.attr('data-review-preview-url')).toBe(`${queueUrl()}/${entityCitation.citationId}/preview`);
  });

  it('shows the voice badge for a relationship citation', async () => {
    const res = await managerA.get(queueUrl());
    const $ = cheerio.load(res.text);
    const card = $(`[data-review-card][data-citation-id="${relationshipCitation.citationId}"]`);
    expect(card.length).toBe(1);
    expect(card.attr('data-kind')).toBe('relationship');
    expect(card.find('.review-card-chip').first().text().trim()).toBe('Relationship');
    expect(card.find('.voice-badge').length).toBeGreaterThan(0);
  });

  it('renders the live-message region and the preview modal (FR4.1)', async () => {
    const res = await managerA.get(queueUrl());
    const $ = cheerio.load(res.text);
    expect($('[data-review-live-message]').length).toBe(1);
    expect($('#review-preview-modal').length).toBe(1);
    expect($('#review-preview-modal-close').length).toBe(1);
  });

  it('shows an error state and logs the error when the list query fails (FR3)', async () => {
    const logger = require('../../utils/logger');
    const logSpy = jest.spyOn(logger, 'error').mockImplementation(() => Promise.resolve());
    const listSpy = jest.spyOn(db.citationsAsync, 'list').mockRejectedValueOnce(new Error('boom'));
    try {
      const res = await managerA.get(queueUrl());
      expect(res.status).toBe(200);
      expect(res.text).not.toContain('No extraction evidence is waiting');
      const $ = cheerio.load(res.text);
      const alert = $('[data-knowledge-load-error]');
      expect(alert.length).toBe(1);
      expect(alert.text()).toContain("Couldn't load");
      expect(alert.text()).toContain('Try again');
      expect(logSpy).toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
