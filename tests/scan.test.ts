import test = require('node:test');
import assert = require('node:assert/strict');
import { tmpDir } from './helpers/tmp';
import path = require('node:path');
import { scanSource, scanFiles, findFiles, tokenize } from '../dist/lib/scan';
import { resolveOptions } from '../dist/lib/options';
import { refId } from '../dist/lib/keys';
import fs = require('node:fs');

const FIXTURES = path.join(__dirname, '..', 'tests', 'fixtures', 'scan');
const config = resolveOptions({ cacheTtl: 0 }, {});

function scanFixture(name: string) {
  return scanFiles([path.join(FIXTURES, name)], config, FIXTURES).map((e) => ({
    line: e.line,
    kind: e.kind,
    title: e.title,
    reason: e.reason,
    refs: e.rawRefs.map(refId),
    conditional: Boolean(e.conditional),
    loadTime: e.loadTime,
  }));
}

test('Playwright: title forms, details, runtime and describe-level modifiers, comments', () => {
  assert.deepEqual(scanFixture('playwright.spec.ts'), [
    { line: 3, kind: 'skip', title: 'static skip blocked by PROJ-1', reason: undefined, refs: ['key:PROJ-1'], conditional: false, loadTime: true },
    { line: 7, kind: 'fixme', title: 'fixme with details', reason: undefined, refs: ['key:PROJ-2', 'jira:PROJ-3'], conditional: false, loadTime: true },
    { line: 10, kind: 'skip', title: 'runtime skip in the body', reason: 'Safari crash, see PROJ-4', refs: ['key:PROJ-4', 'github:example/repo#12'], conditional: true, loadTime: false },
    { line: 15, kind: 'skip', title: 'no reason at all', reason: undefined, refs: [], conditional: false, loadTime: false },
    { line: 23, kind: 'skip', title: 'checkout (every test)', reason: 'describe level, load time, ISO-8601 dates break it', refs: ['key:PROJ-5'], conditional: false, loadTime: true },
    { line: 28, kind: 'skip', title: 'fixture condition (every test)', reason: 'firefox: PROJ-6', refs: ['key:PROJ-6'], conditional: true, loadTime: false },
    { line: 32, kind: 'fixme', title: 'broken suite', reason: undefined, refs: [], conditional: false, loadTime: true },
    { line: 37, kind: 'fail', title: 'known failure', reason: undefined, refs: ['key:PROJ-7'], conditional: false, loadTime: true },
    { line: 49, kind: 'skip', title: '(every test in the file)', reason: 'mobile layout, see #34', refs: ['github:?#34'], conditional: true, loadTime: false },
  ]);
});

test('Jest: it.skip, test.skip, xit, xdescribe, test.failing, skip.each; todo is not a skip', () => {
  assert.deepEqual(scanFixture('jest.test.js').map((e) => [e.line, e.kind, e.title, e.refs]), [
    [2, 'skip', 'cart › adds an item (PROJ-10)', ['key:PROJ-10']],
    [7, 'skip', 'cart › removes an item', ['github:example/repo#77']],
    [9, 'skip', 'cart › old behaviour', []],
    [11, 'fail', 'cart › known failing ENG-3', ['key:ENG-3']],
    [18, 'skip', 'legacy', []],
    [22, 'skip', 'table %i blocked by PROJ-11', ['key:PROJ-11']],
  ]);
});

test('Vitest: describe.skip, skipIf; runIf is not a skip', () => {
  assert.deepEqual(scanFixture('vitest.test.ts').map((e) => [e.line, e.title, e.refs, e.conditional]), [
    [3, 'vitest suite, UTF-8 handling, waiting on PROJ-20', ['key:PROJ-20'], false],
    [7, 'paths on windows, PROJ-21', ['key:PROJ-21'], true],
    [13, 'always skipped', [], false],
  ]);
});

test('Mocha: it.skip, this.skip() under an if, context.skip, xspecify', () => {
  assert.deepEqual(scanFixture('mocha.spec.js').map((e) => [e.line, e.title, e.refs, e.conditional, e.loadTime]), [
    [4, 'api › returns 200 (ENG-30)', ['key:ENG-30'], false, true],
    [9, 'api › skips itself at run time', ['key:ENG-31'], true, false],
    [13, 'api › context block SHA-256 checks', [], false, true],
    [17, 'api › pending', [], false, true],
  ]);
});

test('Cypress: it.skip with a Linear URL in the title, a block comment above', () => {
  assert.deepEqual(scanFixture('checkout.cy.js').map((e) => [e.line, e.refs]), [
    [2, ['linear:ENG-40']],
    [13, ['key:PROJ-41']],
  ]);
});

test('calls inside strings, templates, regexes and comments are not calls', () => {
  const src = [
    "const a = 'test.skip(\"x\")';",
    'const b = `it.skip(${"y"})`;',
    'const c = /describe\\.skip\\(/;',
    '// test.skip(true, "PROJ-1")',
    '/* xit("z", () => {}) */',
    'foo.test.skip(true);',
    'function test(skip) {}',
  ].join('\n');
  assert.deepEqual(scanSource(src, 'x.spec.js', config), []);
});

test('the tokenizer survives JSX apostrophes, division and unterminated input', () => {
  const src = "const x = a / b / c;\nconst el = <p>Don't</p>;\ntest.skip(true, 'PROJ-8');\nconst y = `open";
  const entries = scanSource(src, 'x.spec.tsx', config);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].line, 3);
  assert.deepEqual(entries[0].rawRefs.map(refId), ['key:PROJ-8']);
  assert.ok(tokenize('a /= 2; /re/g.test(x)').tokens.some((t) => t.type === 'regex'));
});

test('a lone apostrophe ends at its line and does not hide a skip on a later line', () => {
  // A quote cannot span lines, so a stray apostrophe must not pair with a quote
  // further down and take the skip with it.
  const later = "\ntest.skip(true, 'PROJ-12');\nconst z = 'ok';";
  for (const [src, file] of [
    ["const el = <p>Don't</p>;" + later, 'x.spec.ts'],
    ["foo(it's);" + later, 'x.spec.js'],
    ["foo(it's);" + later, 'x.spec.tsx'],
  ]) {
    const entries = scanSource(src, file, config);
    assert.deepEqual(entries.map((e) => [e.line, e.rawRefs.map(refId)]), [[2, ['key:PROJ-12']]], `${file}: ${src.split('\n')[0]}`);
  }
});

test('one-line if, condition false, string concatenation and a reason-only call', () => {
  const src = [
    "test('a', async () => {",
    "  if (process.env.CI) test.skip();",
    "  test.skip(false, 'PROJ-9');",
    "  test.fixme(true, 'blocked by ' + 'PROJ-10');",
    "  test.skip('only a reason, PROJ-11');",
    '});',
  ].join('\n');
  const e = scanSource(src, 'x.spec.js', config);
  assert.deepEqual(e.map((x) => [x.line, x.kind, Boolean(x.conditional), x.reason]), [
    [2, 'skip', true, undefined],
    [4, 'fixme', false, 'blocked by PROJ-10'],
    [5, 'skip', false, 'only a reason, PROJ-11'],
  ]);
});

test('findFiles: folders find test files only, globs match any source file', () => {
  const rel = (list: string[]) => list.map((f) => path.relative(FIXTURES, f));
  assert.deepEqual(rel(findFiles(['.'], FIXTURES)), ['checkout.cy.js', 'component.test.jsx', 'jest.test.js', 'mocha.spec.js', 'playwright.spec.ts', 'vitest.test.ts']);
  assert.deepEqual(rel(findFiles(['*.cy.js', 'mocha.spec.js'], FIXTURES)), ['checkout.cy.js', 'mocha.spec.js']);
  assert.throws(() => findFiles(['missing'], FIXTURES), /no such file or folder: missing/);
});

test('findFiles: a glob is matched in the same path form as the files, wherever it points', () => {
  const rel = (list: string[]) => list.map((f) => path.relative(FIXTURES, f));
  assert.deepEqual(rel(findFiles(['./*.cy.js'], FIXTURES)), ['checkout.cy.js']);
  assert.deepEqual(rel(findFiles(['../scan/*.cy.js'], FIXTURES)), ['checkout.cy.js']);
  assert.deepEqual(rel(findFiles(['../fixtures/scan/mocha.*'], path.join(FIXTURES, '..', '..', 'playwright'))), ['mocha.spec.js']);
});

test('only comments in the call head and directly above it name the blocker', () => {
  const src = [
    "test.fixme('static', async () => { // PROJ-1 after the brace is body",
    '  // regression guard for PROJ-2',
    '});',
    "test.describe.skip('suite', () => {",
    "  test('inner', async () => {",
    '    // this verifies PROJ-3',
    '  });',
    '});',
    "test('runtime', async () => {",
    '  // PROJ-4 is why',
    '  test.skip(); // and PROJ-5',
    '  // PROJ-6 is below the call',
    '});',
    "test.skip('head', /* PROJ-7 */ async () => {});",
    'foo(); // PROJ-8 trails code on the line above',
    "test.skip('after code', () => {});",
    "test.skip('one line', async () => {}); // PROJ-9 after a callback",
  ].join('\n');
  const got = scanSource(src, 'x.spec.js', config).map((e) => [e.line, e.rawRefs.map(refId), e.commentRefs.map(refId)]);
  assert.deepEqual(got, [
    [1, [], []],
    [4, [], []],
    [11, ['key:PROJ-4', 'key:PROJ-5'], ['key:PROJ-4', 'key:PROJ-5']],
    [14, ['key:PROJ-7'], ['key:PROJ-7']],
    [16, [], []],
    [17, [], []],
  ]);
});

test('a comment above beats a key in the title; the title is the fallback', () => {
  const src = [
    '// Blocked by PROJ-1',
    "it.skip('covers PROJ-2', () => {});",
    "it.skip('only the title PROJ-3', () => {});",
    "test.describe('suite PROJ-4', () => {",
    "  test.skip(true, 'PROJ-5');",
    '});',
  ].join('\n');
  assert.deepEqual(scanSource(src, 'x.spec.js', config).map((e) => e.rawRefs.map(refId)), [['key:PROJ-1'], ['key:PROJ-3'], ['key:PROJ-5']]);
});

test('a bare #N in a comment is never an issue, even after a context word', () => {
  const cfg = resolveOptions({ cacheTtl: 0, githubRepo: 'example/app' }, {});
  const src = "// see #4, step #5, example/repo#6\ntest.skip(true, 'see #7');";
  assert.deepEqual(scanSource(src, 'x.spec.js', cfg)[0].rawRefs.map(refId), ['github:example/app#7', 'github:example/repo#6']);
});

test('a modifier outside any test records the lines it applies to', () => {
  const src = [
    "test.describe('outer', () => {",
    "  test.skip(({ browserName }) => browserName === 'webkit', 'PROJ-1');",
    "  test('a', async () => { test.skip(); });",
    '});',
    "test.beforeEach(async () => { test.skip(process.env.X, 'PROJ-2'); });",
  ].join('\n');
  const e = scanSource(src, 'x.spec.js', config);
  assert.deepEqual(e.map((x) => [x.line, x.scope]), [[2, { from: 1, to: 4 }], [3, undefined], [5, { from: 1, to: 5 }]]);
});

test('JSX text is not code: apostrophes, a lone backtick and closing tags', () => {
  assert.deepEqual(scanFixture('component.test.jsx').map((e) => [e.line, e.refs]), [
    [1, ['key:PROJ-50']],
    [3, ['key:PROJ-51']],
    [4, ['key:PROJ-52']],
    [11, ['key:PROJ-53']],
    [12, ['key:PROJ-54']],
    [13, ['key:PROJ-55']],
    [14, ['key:PROJ-56']],
  ]);
});

test('a "<" that is not a JSX element stays punctuation', () => {
  const ts = "const x = <Foo>bar; test.skip(true, 'PROJ-1');\nconst y = a < b; test.skip(true, 'PROJ-2');";
  assert.deepEqual(scanSource(ts, 'x.spec.ts', config).map((e) => e.rawRefs.map(refId)), [['key:PROJ-1'], ['key:PROJ-2']]);
  const tsx = "const f = <T,>(x: T) => x; test.skip(true, 'PROJ-3');\nconst g = <T extends object>(x: T) => x; test.skip(true, 'PROJ-4');";
  assert.deepEqual(scanSource(tsx, 'x.spec.tsx', config).map((e) => e.rawRefs.map(refId)), [['key:PROJ-3'], ['key:PROJ-4']]);
  assert.ok(tokenize('<div>a</div>').tokens.every((t) => t.type === 'jsx'));
  assert.ok(!tokenize('<div>a</div>', { jsx: false }).tokens.some((t) => t.type === 'jsx'));
});

test('runIf alone is not a skip; an explicit skip in the same chain is', () => {
  const src = "it.runIf(process.env.CI)('runs on CI PROJ-1', () => {});\nit.skip.runIf(process.env.CI)('always skipped PROJ-2', () => {});";
  assert.deepEqual(scanSource(src, 'x.test.js', config).map((e) => [e.line, e.kind, e.rawRefs.map(refId)]), [[2, 'skip', ['key:PROJ-2']]]);
});

test('an else branch makes a one-line skip conditional', () => {
  const src = "test('a', async () => {\n  if (x) { go(); } else test.skip();\n});";
  const [e] = scanSource(src, 'x.spec.js', config);
  assert.equal(e.conditional, true);
});

test('a template nested in a template expression does not end the outer one early', () => {
  const src = "const s = `a ${`}`} b`; test.skip(true, 'PROJ-1');\nconst t = `${'}'}`; test.skip(true, 'PROJ-2');";
  assert.deepEqual(scanSource(src, 'x.spec.js', config).map((e) => e.rawRefs.map(refId)), [['key:PROJ-1'], ['key:PROJ-2']]);
});

test('a template literal annotation description is read', () => {
  const src = "test('a', { annotation: { type: 'issue', description: `PROJ-3` } }, async () => {\n  test.skip();\n});";
  assert.deepEqual(scanSource(src, 'x.spec.js', config)[0].rawRefs.map(refId), ['key:PROJ-3']);
});

test('findFiles never looks inside node_modules', (t) => {
  const dir = tmpDir(t, 'find');
  fs.mkdirSync(path.join(dir, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'dep', 'x.spec.js'), '');
  fs.writeFileSync(path.join(dir, 'a.spec.js'), '');
  assert.deepEqual(findFiles(['.'], dir).map((f) => path.relative(dir, f)), ['a.spec.js']);
  assert.deepEqual(findFiles(['**/*.js'], dir).map((f) => path.relative(dir, f)), ['a.spec.js']);
});
