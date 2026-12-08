'use strict';

// Regression for #122 (FR2): a form post that failed the CSRF check was
// redirected to `/` with the message stored in `authError`, which only the
// sign-in page reads. The landing page showed nothing, so the user's work was
// silently dropped, and the message surfaced later as a stale error on
// `/login`. Per docs/ui-template-standards.md "CSRF" and "Feedback States", the
// notice now lives in its own session key and the shared header renders it
// once, on whatever page the user lands on.

const request = require('supertest');
const {
  bootCuratorApp,
  createAdminAgent,
  extractCsrfToken,
  parseHtml
} = require('../helpers/curator-ui');

const NOTICE = 'Your session expired. Please try again.';

function noticeAlerts(html) {
  const $ = parseHtml(html);
  return $('.alert').filter((_, el) => $(el).text().trim() === NOTICE);
}

describe('CSRF failure notice (#122)', () => {
  let app;
  let agent;

  beforeAll(async () => {
    ({ app } = await bootCuratorApp());
    agent = await createAdminAgent(app, 'csrfnoticeadmin');
  }, 180_000);

  it('redirects a bad-token form post to / and shows the notice there once', async () => {
    const res = await agent
      .post('/account')
      .type('form')
      .send({ _csrf: 'not-a-valid-token', display_name: 'x' });

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/');

    const landing = await agent.get('/');
    expect(landing.status).toBe(200);
    const alerts = noticeAlerts(landing.text);
    expect(alerts).toHaveLength(1);
    expect(alerts.first().attr('role')).toBe('status');
  });

  it('does not show the notice again on the next page load', async () => {
    const again = await agent.get('/');
    expect(again.status).toBe(200);
    expect(again.text).not.toContain(NOTICE);
  });

  it('never leaves a stale notice for the sign-in page after signing out', async () => {
    const outAgent = request.agent(app);
    const loginPage = await outAgent.get('/login');
    await outAgent
      .post('/login')
      .type('form')
      .send({ username: 'csrfnoticeadmin', password: 'pw-abcdefgh99!', _csrf: extractCsrfToken(loginPage.text) });
    const home = await outAgent.get('/');
    await outAgent
      .post('/logout')
      .type('form')
      .send({ _csrf: extractCsrfToken(home.text) });

    // A form left open across the sign-out now fails the check.
    const stale = await outAgent
      .post('/account')
      .type('form')
      .send({ _csrf: 'not-a-valid-token' });
    expect(stale.headers.location).toBe('/');

    const landing = await outAgent.get('/');
    expect(noticeAlerts(landing.text)).toHaveLength(1);

    const signIn = await outAgent.get('/login');
    expect(signIn.status).toBe(200);
    expect(signIn.text).not.toContain(NOTICE);
  });
});
