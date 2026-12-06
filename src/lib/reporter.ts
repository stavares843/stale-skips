import { resolveOptions } from './options';
import { collectFromSuite, describeTest } from './collect';
import { displayPath } from './paths';
import type { PwConfig, PwSuite } from './collect';
import { analyze as analyzeFn } from './analyze';
import { extractRefs as extractRefsFn } from './keys';
import { formatText as formatTextFn, formatMarkdown as formatMarkdownFn, formatJson as formatJsonFn } from './format';
import { mask as maskFn } from './mask';
import { scanFiles as scanFilesFn, findFiles as findFilesFn, scanSource as scanSourceFn } from './scan';
import type { ScanEntry } from './scan';
import { writeReports as writeReportsFn, forOutput } from './outputs';
import type * as T from './types';
import { errorMessage, errorStack } from './errors';

const NAME = 'stale-skips';
const PLAYWRIGHT_OPTIONS = new Set(['configDir', 'onlyFailures', 'outputFile', 'outputFolder']);

/**
 * Playwright reporter: at the end of the run, looks up the issue behind every
 * skip, fixme and fail marker. Also works with --list, where only static markers exist.
 * Typed structurally, so the published types need no Playwright.
 */
class StaleSkipsReporter {
  options: T.Options;
  config: T.Config;
  playwrightConfig: PwConfig | undefined = undefined;
  suite: PwSuite | undefined = undefined;
  /** The report of the last run, after onEnd. */
  report: T.Report | undefined = undefined;

  static default: typeof StaleSkipsReporter = StaleSkipsReporter;
  static StaleSkipsReporter: typeof StaleSkipsReporter = StaleSkipsReporter;

  constructor(options: T.Options = {}) {
    // Playwright adds configDir, onlyFailures and "_" names of its own; any other unknown
    // name is likely a typo and warns. Bad values throw now, before any test runs.
    const own: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(options || {})) {
      if (!PLAYWRIGHT_OPTIONS.has(k) && !k.startsWith('_')) own[k] = v;
    }
    this.options = own as T.Options;
    this.config = resolveOptions(own, process.env, { onUnknown: (m) => this.warn(`${m} (ignored)`) });
  }

  printsToStdio(): boolean {
    return false;
  }

  onBegin(config: PwConfig, suite: PwSuite): void {
    this.playwrightConfig = config;
    this.suite = suite;
  }

  log(message: string): void {
    console.log(maskFn(message));
  }

  warn(message: string): void {
    console.warn(maskFn(`[${NAME}] WARNING: ${message}`));
  }

  /** True when no test has a result: a --list run, or one that stopped before any test. */
  isListRun(): boolean {
    return this.suite!.allTests().every((t) => !t.results || t.results.length === 0);
  }

  /** Scan the suite's test files; both use displayPath, so paths match collectFromSuite's. */
  scanSuiteFiles(rootDir: string): ScanEntry[] | undefined {
    const files = [...new Set(this.suite!.allTests().map((t) => t.location && t.location.file).filter((f): f is string => Boolean(f)))];
    try {
      return scanFilesFn(files, this.config, rootDir);
    } catch (err: unknown) {
      this.warn(`could not read the test files: ${errorMessage(err)}`);
      return undefined;
    }
  }

  async collect(mode: 'run' | 'list'): Promise<T.Entry[]> {
    // Relative to where the run started, so paths are clickable; Playwright's rootDir is not.
    const rootDir = process.cwd();
    const suite = this.suite!;
    if (!this.config.scanSources) return collectFromSuite(suite, this.config, { rootDir, origin: mode });

    // Comments next to a skip can name the issue, and list mode misses runtime skips entirely.
    const scanned = this.scanSuiteFiles(rootDir);
    if (!scanned) return collectFromSuite(suite, this.config, { rootDir, origin: mode });
    const at = new Map(scanned.map((s) => [`${s.file}:${s.line}`, s]));
    const commentRefs = (file: string, markerLine: number): T.RawRef[] | undefined => {
      const s = at.get(`${file}:${markerLine}`);
      return s ? s.commentRefs : undefined;
    };
    const entries = collectFromSuite(suite, this.config, { rootDir, origin: mode, commentRefs });
    if (mode === 'list') entries.push(...this.runtimeSkips(scanned, entries, rootDir));
    return entries;
  }

  /**
   * In list mode, runtime skips from the scan, placed at each test they apply to.
   * A test with a static marker never runs, so a runtime skip inside it is not counted twice.
   */
  runtimeSkips(scanned: ScanEntry[], entries: T.Entry[], rootDir: string): T.Entry[] {
    const marked = new Set(entries.map((e) => `${e.file}:${e.line}`));
    const tests = new Map<string, ReturnType<typeof describeTest> & { projects: string[] }>();
    for (const t of this.suite!.allTests()) {
      const d = describeTest(t, rootDir);
      const key = `${d.file}:${d.line}:${d.title}`;
      const known = tests.get(key) || { ...d, projects: [] };
      if (d.project && !known.projects.includes(d.project)) known.projects.push(d.project);
      tests.set(key, known);
    }
    const out: T.Entry[] = [];
    for (const s of scanned) {
      if (s.loadTime) continue;
      const base: T.Entry = { ...s, markerLine: s.line, origin: 'scan' };
      delete base.scope;
      delete base.testLine;
      if (s.testLine) {
        if (!marked.has(`${s.file}:${s.testLine}`)) out.push({ ...base, line: s.testLine, projects: [] });
        continue;
      }
      // A describe-level or file-level skip: one entry per test in its scope.
      const scope = s.scope!;
      const inScope = [...tests.values()].filter((t) => t.file === s.file && (t.line as number) >= scope.from && (t.line as number) <= scope.to);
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

  async onEnd(_result?: { status?: string }): Promise<{ status?: 'failed' } | undefined> {
    if (!this.suite) return undefined;
    const mode = this.isListRun() ? 'list' : 'run';
    const shard = this.playwrightConfig && this.playwrightConfig.shard;
    let report: T.Report;
    try {
      const entries = await this.collect(mode);
      report = await analyzeFn(entries, this.config, { mode, shard });
    } catch (err: unknown) {
      this.warn(`could not check skipped tests: ${errorStack(err)}`);
      return this.config.failOnLookupError ? { status: 'failed' } : undefined;
    }
    this.report = report;
    this.log(`\n${formatTextFn(forOutput(report, this.config), { maxLines: this.config.maxLines })}\n`);
    await this.writeOutputs(report);
    return report.failures.length ? { status: 'failed' } : undefined;
  }

  async writeOutputs(report: T.Report): Promise<void> {
    const { written, problems } = writeReportsFn(report, this.config);
    for (const p of problems) this.warn(p);
    const files = written.filter((f) => f !== process.env.GITHUB_STEP_SUMMARY);
    if (files.length) this.log(`stale-skips: reports written to ${files.map((f) => displayPath(process.cwd(), f)).join(' and ')}`);
  }
}

// The building blocks are attached at run time by index; declared here so that both
// Reporter.analyze(...) and an ESM `import { analyze }` type-check.
declare namespace StaleSkipsReporter {
  export type Options = T.Options;
  export type Report = T.Report;
  export type Issue = T.Issue;
  export type MarkedTest = T.MarkedTest;
  export type IssueRef = T.IssueRef;
  export type Bucket = T.Bucket;
  export type FailOn = T.FailOn;
  export type ProviderName = T.ProviderName;
  export type Env = T.Env;
  export type Config = T.Config;
  export const analyze: typeof analyzeFn;
  export const extractRefs: typeof extractRefsFn;
  export const resolveOptions: typeof import('./options').resolveOptions;
  export const formatText: typeof formatTextFn;
  export const formatMarkdown: typeof formatMarkdownFn;
  export const formatJson: typeof formatJsonFn;
  export const writeReports: typeof writeReportsFn;
  export const scanFiles: typeof scanFilesFn;
  export const findFiles: typeof findFilesFn;
  export const scanSource: typeof scanSourceFn;
  export const mask: typeof maskFn;
}

export = StaleSkipsReporter;
