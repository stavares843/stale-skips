'use strict';

const { resolveOptions } = require('./options');
const { collectFromSuite, relative, describeTest } = require('./collect');
const { analyze } = require('./analyze');
const { formatText } = require('./format');
const { mask } = require('./mask');
const { scanFiles } = require('./scan');
const { writeReports, forOutput } = require('./outputs');
const path = require('node:path');

const NAME = 'stale-skips';
const PLAYWRIGHT_OPTIONS = new Set(['configDir', 'onlyFailures', 'outputFile', 'outputFolder']);

/**
 * Playwright reporter. At the end of the run it looks up the issue behind
 * every skip, fixme and fail marker and prints which skips are stale.
 *
 * It also works with --list, which loads every test file without running
 * anything: static markers (test.skip('title', fn), test.describe.skip,
 * a describe-level test.skip(condition, reason)) are visible then. Markers
 * that only exist at run time are not; see the README's "List mode".
 */
class StaleSkipsReporter {
  constructor(options = {}) {
    // Playwright adds options of its own to every reporter's (configDir,
    // onlyFailures and names starting with "_"). They are dropped; any other
    // unknown name is probably a typo and gets a warning. Bad values of known
    // options throw now, so a mistake stops the run before any test runs.
    const own = {};
    for (const [k, v] of Object.entries(options || {})) {
      if (!PLAYWRIGHT_OPTIONS.has(k) && !k.startsWith('_')) own[k] = v;
    }
    this.options = own;
    this.config = resolveOptions(own, process.env, { onUnknown: (m) => this.warn(`${m} (ignored)`) });
  }

  printsToStdio() {
    return false;
  }

  onBegin(config, suite) {
    this.playwrightConfig = config;
    this.suite = suite;
  }

  log(message) {
    console.log(mask(message));
  }

  warn(message) {
    console.warn(mask(`[${NAME}] WARNING: ${message}`));
  }

  /** True when no test has a result: a --list run, or one that stopped before any test. */
  isListRun() {
    return this.suite.allTests().every((t) => !t.results || t.results.length === 0);
  }

  /** Scan the suite's test files. Returns entries with paths as collectFromSuite writes them, or undefined. */
  scanSuiteFiles(rootDir) {
    const files = [...new Set(this.suite.allTests().map((t) => t.location && t.location.file).filter(Boolean))];
    const out = [];
    try {
      for (const f of files) {
        for (const s of scanFiles([f], this.config, rootDir)) out.push({ ...s, file: relative(rootDir, f) });
      }
    } catch (err) {
      this.warn(`could not read the test files: ${err.message}`);
      return undefined;
    }
    return out;
  }

  async collect(mode) {
    // Paths relative to where the run started, so they can be clicked in a
    // terminal; Playwright's rootDir is the test folder, which is not.
    const rootDir = process.cwd();
    if (!this.config.scanSources) return collectFromSuite(this.suite, this.config, { rootDir, origin: mode });

    // Read the test files too. Comments next to a skip call can name the
    // issue, and in list mode the skips that Playwright only evaluates at run
    // time (test.skip() in a test body or a hook, a describe-level skip with
    // a fixture condition) are not in the suite at all.
    const scanned = this.scanSuiteFiles(rootDir);
    if (!scanned) return collectFromSuite(this.suite, this.config, { rootDir, origin: mode });
    const at = new Map(scanned.map((s) => [`${s.file}:${s.line}`, s]));
    const commentRefs = (file, markerLine) => {
      const s = at.get(`${file}:${markerLine}`);
      return s ? s.commentRefs : undefined;
    };
    const entries = collectFromSuite(this.suite, this.config, { rootDir, origin: mode, commentRefs });
    if (mode === 'list') entries.push(...this.runtimeSkips(scanned, entries, rootDir));
    return entries;
  }

  /**
   * In list mode, the skips Playwright only sees at run time, from the scan,
   * reported the way a real run reports them: at each test they apply to.
   * A test that already carries a static marker is skipped by it and never
   * runs, so a runtime skip inside it is not counted a second time.
   */
  runtimeSkips(scanned, entries, rootDir) {
    const marked = new Set(entries.map((e) => `${e.file}:${e.line}`));
    const tests = new Map();
    for (const t of this.suite.allTests()) {
      const d = describeTest(t, rootDir);
      const key = `${d.file}:${d.line}:${d.title}`;
      const known = tests.get(key) || { ...d, projects: [] };
      if (d.project && !known.projects.includes(d.project)) known.projects.push(d.project);
      tests.set(key, known);
    }
    const out = [];
    for (const s of scanned) {
      if (s.loadTime) continue;
      const base = { ...s, markerLine: s.line, origin: 'scan' };
      delete base.scope;
      delete base.testLine;
      if (s.testLine) {
        if (!marked.has(`${s.file}:${s.testLine}`)) out.push({ ...base, line: s.testLine, projects: [] });
        continue;
      }
      // A describe-level or file-level skip: one entry per test in its scope.
      const inScope = [...tests.values()].filter((t) => t.file === s.file && t.line >= s.scope.from && t.line <= s.scope.to);
      if (!inScope.length) {
        out.push({ ...base, projects: [] });
        continue;
      }
      for (const t of inScope) {
        if (marked.has(`${t.file}:${t.line}`)) continue;
        out.push({ ...base, title: t.title, line: t.line, column: t.column, projects: t.projects });
      }
    }
    return out;
  }

  async onEnd() {
    if (!this.suite) return undefined;
    const mode = this.isListRun() ? 'list' : 'run';
    const shard = this.playwrightConfig && this.playwrightConfig.shard;
    let report;
    try {
      const entries = await this.collect(mode);
      report = await analyze(entries, this.config, { mode, shard });
    } catch (err) {
      this.warn(`could not check skipped tests: ${err && err.stack ? err.stack : err}`);
      return this.config.failOnLookupError ? { status: 'failed' } : undefined;
    }
    this.report = report;
    this.log(`\n${formatText(forOutput(report, this.config), { maxLines: this.config.maxLines })}\n`);
    await this.writeOutputs(report);
    return report.failures.length ? { status: 'failed' } : undefined;
  }

  async writeOutputs(report) {
    const { written, problems } = writeReports(report, this.config);
    for (const p of problems) this.warn(p);
    const files = written.filter((f) => f !== process.env.GITHUB_STEP_SUMMARY);
    const show = (f) => {
      const rel = path.relative(process.cwd(), f);
      return rel && !rel.startsWith('..') ? rel : f;
    };
    if (files.length) this.log(`stale-skips: reports written to ${files.map(show).join(' and ')}`);
  }
}

module.exports = StaleSkipsReporter;
