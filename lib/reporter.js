'use strict';

const { resolveOptions } = require('./options');
const { collectFromSuite } = require('./collect');
const { analyze } = require('./analyze');
const { formatText } = require('./format');
const { mask } = require('./mask');
const { scanFiles } = require('./scan');
const { refId } = require('./keys');
const { writeReports } = require('./outputs');
const path = require('node:path');

const NAME = 'stale-skips';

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
    // Validate now so that a typo stops the run before any test runs.
    this.options = options;
    this.config = resolveOptions(options);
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

  async collect(mode) {
    const rootDir = (this.playwrightConfig && this.playwrightConfig.rootDir) || process.cwd();
    const entries = collectFromSuite(this.suite, this.config, { rootDir, origin: mode });
    if (!this.config.scanSources) return entries;

    // Read the test files too. Comments next to a skip call can name the
    // issue, and in list mode the skips that Playwright only evaluates at run
    // time (test.skip() in a test body or a hook, a describe-level skip with
    // a fixture condition) are not in the suite at all.
    const files = [...new Set(this.suite.allTests().map((t) => t.location && t.location.file).filter(Boolean))];
    let scanned;
    try {
      scanned = scanFiles(files, this.config, rootDir);
    } catch (err) {
      this.warn(`could not read the test files: ${err.message}`);
      return entries;
    }
    const at = new Map(scanned.map((s) => [`${s.file}:${s.line}`, s]));
    for (const e of entries) {
      const s = e.markerLine && at.get(`${e.file}:${e.markerLine}`);
      if (!s) continue;
      const known = new Set(e.rawRefs.map(refId));
      for (const r of s.rawRefs) if (!known.has(refId(r))) e.rawRefs.push(r);
    }
    if (mode === 'list') {
      for (const s of scanned) {
        if (!s.loadTime) entries.push({ ...s, origin: 'scan', projects: [] });
      }
    }
    return entries;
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
    this.log(`\n${formatText(report, { maxLines: this.config.maxLines })}\n`);
    await this.writeOutputs(report);
    return report.failures.length ? { status: 'failed' } : undefined;
  }

  async writeOutputs(report) {
    const { written, problems } = writeReports(report, this.config);
    for (const p of problems) this.warn(p);
    const files = written.filter((f) => f !== process.env.GITHUB_STEP_SUMMARY);
    if (files.length) this.log(`stale-skips: reports written to ${files.map((f) => path.relative(process.cwd(), f) || f).join(' and ')}`);
  }
}

module.exports = StaleSkipsReporter;
