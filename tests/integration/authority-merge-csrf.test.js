'use strict';

// Regression for #105 (FR1): the Merge Authority page passed
// `csrfToken: req.csrfToken ? req.csrfToken() : ''` to render. `req.csrfToken`
// does not exist in this app, so the option rendered an empty token over the
// real `res.locals.csrfToken`, and every merge POST failed the CSRF check and
// bounced to `/`. Per docs/ui-template-standards.md "CSRF", pages take the
// token only from `res.locals.csrfToken`.

const {
  bootCuratorApp,
  createAdminAgent,
  parseHtml
} = require('../helpers/curator-ui');

describe('Merge Authority page CSRF token (#105)', () => {
  let app;
  let db;
  let agent;
  let sourceId;
  let targetId;

  beforeAll(async () => {
    ({ app, db } = await bootCuratorApp());
    agent = await createAdminAgent(app, 'mergecsrfadmin');
    sourceId = await db.authoritiesAsync.create({
      authority_type: 'organization',
      canonical_name: 'Merge CSRF Source',
      description: null,
      properties: {}
    });
    targetId = await db.authoritiesAsync.create({
      authority_type: 'organization',
      canonical_name: 'Merge CSRF Target',
      description: null,
      properties: {}
    });
  }, 180_000);

  it('renders a non-empty token in both the merge form and the csrf-token meta tag', async () => {
    const res = await agent.get(`/admin/knowledge/authorities/merge?source_id=${sourceId}`);
    expect(res.status).toBe(200);
    const $ = parseHtml(res.text);

    const formToken = $(`form[action="/admin/knowledge/authorities/${sourceId}/merge"] input[name="_csrf"]`).attr('value');
    const metaToken = $('meta[name="csrf-token"]').attr('content');

    expect(formToken).toBeTruthy();
    expect(metaToken).toBeTruthy();
  });

  it('merges the source into the target when the form token is posted', async () => {
    const page = await agent.get(`/admin/knowledge/authorities/merge?source_id=${sourceId}`);
    const $ = parseHtml(page.text);
    const formToken = $(`form[action="/admin/knowledge/authorities/${sourceId}/merge"] input[name="_csrf"]`).attr('value');

    const res = await agent
      .post(`/admin/knowledge/authorities/${sourceId}/merge`)
      .type('form')
      .send({ _csrf: formToken, target_authority_id: String(targetId) });

    expect(res.status).toBe(302);
    expect(res.headers.location).not.toBe('/');
    expect(res.headers.location).toContain(`/authorities/${targetId}`);
    expect(await db.authoritiesAsync.getById(sourceId)).toBeFalsy();
    expect(await db.authoritiesAsync.getById(targetId)).toBeTruthy();
  });
});
