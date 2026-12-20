'use strict';

/**
 * #125 FR8: the shared knowledge page scripts take every endpoint and link
 * URL from page configuration, so the same script works on the admin and the
 * manage surface. A literal `/admin/` path in either script would send a
 * collection manager to a route `server.js` refuses for non-admins.
 *
 * Per docs/ui-template-standards.md (shared knowledge page scripts read their
 * URLs from page configuration).
 */

const fs = require('fs');
const path = require('path');

const SCRIPTS = [
  'public/js/review-extractions.js',
  'public/js/admin-authority-suggestions.js'
];

// String literals in single, double or backtick quotes. Comments are
// stripped first so an explanatory comment naming an admin path is allowed.
function stringLiterals(source) {
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
  const literals = [];
  const re = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
  let match;
  while ((match = re.exec(withoutComments)) !== null) {
    literals.push(match[0]);
  }
  return literals;
}

describe('shared knowledge scripts carry no /admin/ literal', () => {
  it.each(SCRIPTS)('%s', (relativePath) => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', relativePath), 'utf8');
    const literals = stringLiterals(source);
    expect(literals.length).toBeGreaterThan(0);
    const offenders = literals.filter((literal) => literal.includes('/admin/'));
    expect(offenders).toEqual([]);
  });
});
