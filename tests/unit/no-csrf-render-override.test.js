'use strict';

// Convention guard for FR1.2 (#105). A `csrfToken:` render option overrides
// `res.locals.csrfToken`, and the three that existed rendered an empty token
// because `req.csrfToken` is not defined in this app. Per
// docs/ui-template-standards.md "CSRF", `res.locals.csrfToken` (set by
// middleware/csrf.js `ensureCsrfToken`) is the only source of the page token.

const fs = require('fs');
const path = require('path');

const ROUTES_DIR = path.join(__dirname, '..', '..', 'routes');

function listJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

describe('routes never pass a csrfToken render option', () => {
  it('has no `csrfToken:` property in any file under routes/', () => {
    const hits = [];
    for (const file of listJsFiles(ROUTES_DIR)) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (/\bcsrfToken\s*:/.test(line)) {
          hits.push(`${path.relative(path.join(ROUTES_DIR, '..'), file)}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(hits).toEqual([]);
  });
});
