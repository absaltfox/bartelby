'use strict';

// Convention guard for review finding R-02 (FR6, FR7). Since the error
// handler moved to middleware/error-handler.js, it answers with JSON only for
// a background request as defined by utils/request-kind.js
// `isBackgroundRequest`: an `X-CSRF-Token` header, an `Accept` that prefers
// JSON, or a path under `/api/`. The sentiment-cluster page scripts call
// `/admin/knowledge/sentiment/...` paths, which are not under `/api/`, so each
// of their fetches must identify itself as background by its headers, or a
// server error would come back as the HTML error page instead of JSON.
// Scope: these two files only (other page scripts are review point R-03).

const fs = require('fs');
const path = require('path');

const JS_DIR = path.join(__dirname, '..', '..', 'public', 'js');
const PAGE = 'sentiment-clusters-page.js';
const DRAWER = 'sentiment-clusters-drawer.js';

// Returns the source text of every `fetch(...)` call's argument list, found by
// matching parentheses while skipping string literals.
function fetchCalls(source) {
  const calls = [];
  const re = /\bfetch\(/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    const start = match.index + match[0].length;
    let depth = 1;
    let quote = null;
    let i = start;
    for (; i < source.length && depth > 0; i++) {
      const ch = source[i];
      if (quote) {
        if (ch === '\\') i++;
        else if (ch === quote) quote = null;
      } else if (ch === '\'' || ch === '"' || ch === '`') {
        quote = ch;
      } else if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        depth--;
      }
    }
    if (depth !== 0) throw new Error('Unbalanced fetch( call at offset ' + match.index);
    const line = source.slice(0, match.index).split('\n').length;
    calls.push({ args: source.slice(start, i - 1), line });
  }
  return calls;
}

function load(file) {
  return fetchCalls(fs.readFileSync(path.join(JS_DIR, file), 'utf8'))
    .map((c) => Object.assign({ file }, c));
}

const ACCEPT_JSON = /['"]?Accept['"]?\s*:\s*['"]application\/json['"]/;
const CSRF_HEADER = /['"]X-CSRF-Token['"]\s*:/;
const POST = /method\s*:\s*['"]POST['"]/;

function findCall(calls, urlFragment) {
  const found = calls.filter((c) => c.args.indexOf(urlFragment) !== -1);
  if (found.length !== 1) {
    throw new Error('Expected one fetch to ' + urlFragment + ', found ' + found.length);
  }
  return found[0];
}

describe('sentiment-cluster page scripts ask for JSON on background fetches', () => {
  const pageCalls = load(PAGE);
  const drawerCalls = load(DRAWER);
  const allCalls = pageCalls.concat(drawerCalls);

  it('finds the expected fetch calls (the scanner is not silently empty)', () => {
    expect(pageCalls).toHaveLength(2);
    expect(drawerCalls).toHaveLength(7);
  });

  it.each([
    [PAGE, '\'/admin/knowledge/sentiment/clusters/api/runs/\' + runId'],
    [DRAWER, '\'/admin/knowledge/sentiment/clusters/api/clusters/\' + currentClusterId + \'/members\''],
    [DRAWER, '\'/admin/knowledge/sentiment/labels.json\'']
  ])('%s GET %s sends Accept: application/json', (file, urlFragment) => {
    const call = findCall(file === PAGE ? pageCalls : drawerCalls, urlFragment);
    expect(POST.test(call.args)).toBe(false);
    expect(call.args).toMatch(ACCEPT_JSON);
  });

  it('every POST fetch sends X-CSRF-Token or Accept: application/json', () => {
    const posts = allCalls.filter((c) => POST.test(c.args));
    expect(posts.length).toBe(6);
    const missing = posts
      .filter((c) => !CSRF_HEADER.test(c.args) && !ACCEPT_JSON.test(c.args))
      .map((c) => c.file + ':' + c.line);
    expect(missing).toEqual([]);
  });

  it('no fetch in either file sends neither header', () => {
    const missing = allCalls
      .filter((c) => !CSRF_HEADER.test(c.args) && !ACCEPT_JSON.test(c.args))
      .map((c) => c.file + ':' + c.line);
    expect(missing).toEqual([]);
  });
});
