import type { FullConfig, FullResult, Reporter, Suite } from '@playwright/test/reporter';

declare namespace StaleSkips {
  type Bucket = 'stale' | 'resolved_not_fixed' | 'blocked' | 'untracked' | 'unknown';
  type FailOn = 'stale' | 'resolved_not_fixed' | 'untracked' | 'unknown';
  type ProviderName = 'jira' | 'linear' | 'github';

  /**
   * Reporter and CLI options. Credentials are never options: they are read
   * from JIRA_EMAIL, JIRA_API_TOKEN, JIRA_PAT, LINEAR_API_KEY and GITHUB_TOKEN.
   */
  interface Options {
    /** Fail the run when any of these buckets is not empty. Default []: only report. */
    failOn?: FailOn | FailOn[];
    /** Untracked skips that do not count for failOn 'untracked': a number allowed, or file globs. */
    allowUntracked?: number | string | string[];
    /** Fail the run when any issue lookup did not produce a status. Default false. */
    failOnLookupError?: boolean;
    /** Fail the run when the total time budget ran out before every issue was checked. Default false. */
    failOnBudget?: boolean;
    /** Accept only keys with these prefixes, such as ['PROJ', 'ENG']. Strongly recommended. */
    projects?: string[];
    /** More prefixes that are never issue keys (ISO, UTF, SHA and others are built in). */
    ignorePrefixes?: string[];
    /** Key prefixes that belong to Linear. */
    linearTeams?: string[];
    /** Key prefixes that belong to Jira. */
    jiraProjects?: string[];
    /**
     * The repository a bare #123 or GH-123 points at. Default $GITHUB_REPOSITORY.
     * Set explicitly, a bare #123 is read without a context word such as "see #123".
     */
    githubRepo?: string;
    /** Status names that count as resolved, replacing each provider's own notion. */
    doneStatuses?: string[] | Partial<Record<ProviderName, string[]>>;
    /** Jira resolutions that close an issue without a fix. Default: Won't Do, Won't Fix, Duplicate, Cannot Reproduce, Incomplete, Declined, Rejected, Obsolete. */
    notFixedResolutions?: string[];
    /** Jira REST API version. Default 2. */
    jiraApiVersion?: 2 | 3;
    /** Annotation types whose description names an issue. Default ['issue', 'jira', 'blocked-by', 'linear', 'github']. */
    annotationTypes?: string[];
    /** Milliseconds per request. Default 10000. */
    timeout?: number;
    /** Milliseconds for all lookups together. Default 30000. */
    totalTimeout?: number;
    /** Folder for stale-skips.json and stale-skips.md, or false for none. Default 'stale-skips-report' (reporter), false (CLI). */
    outputDir?: string | false;
    /** Cache file. Default node_modules/.cache/stale-skips/issues.json. */
    cacheFile?: string;
    /** Milliseconds a looked-up status is reused; 0 turns the cache off. Default 900000. */
    cacheTtl?: number;
    /** Append the markdown report to $GITHUB_STEP_SUMMARY when it is set. Default true. */
    stepSummary?: boolean;
    /**
     * Show issue titles. Default: shown, except in the step summary of a public
     * repository ($GITHUB_EVENT_PATH says repository.private is false).
     * true shows them there too; false leaves them out of every output.
     */
    includeTitles?: boolean;
    /** Also read the test files: comments next to skips, and runtime skips in list mode. Default true. */
    scanSources?: boolean;
    /** Tests listed per bucket in the printed summary and the markdown. Default 50. */
    maxLines?: number;
  }

  interface Issue {
    id: string;
    label: string;
    provider: ProviderName;
    providerLabel: string;
    found: boolean;
    status?: string;
    /** Resolved with a fix. */
    done?: boolean;
    /** Resolved without a fix: Won't Do, Linear canceled, GitHub not_planned, a pull request closed unmerged. */
    notFixed?: boolean;
    /** Jira resolution name, Linear 'completed' or 'canceled', GitHub state_reason, 'merged' or 'closed-unmerged'. */
    resolution?: string;
    title?: string;
    url?: string;
    cached?: boolean;
    error?: {
      kind: 'not_found' | 'no_access' | 'not_configured' | 'invalid' | 'other_host' | 'http' | 'network' | 'timeout' | 'budget' | 'not_sent';
      message: string;
    };
  }

  interface MarkedTest {
    bucket: Bucket;
    file: string;
    line?: number;
    column?: number;
    title: string;
    kind: 'skip' | 'fixme' | 'fail';
    reason?: string;
    /** Issue ids, keys of Report.issues. */
    refs: string[];
    /** 'run' and 'list' come from Playwright, 'scan' from reading the file. */
    origin: 'run' | 'list' | 'scan';
    projects?: string[];
    conditional?: boolean;
    condition?: string;
    allowed?: boolean;
    markerLine?: number;
  }

  interface Report {
    tool: 'stale-skips';
    version: 1;
    generatedAt: string;
    mode: 'run' | 'list' | 'scan';
    shard?: { current: number; total: number };
    counts: { total: number; stale: number; resolved_not_fixed: number; blocked: number; untracked: number; unknown: number; allowedUntracked: number };
    /** Present when the time budget ran out: the labels of the issues left unchecked. */
    budget?: { totalTimeout: number; starved: string[] };
    failures: string[];
    notes: string[];
    issues: Issue[];
    tests: MarkedTest[];
    files?: number;
  }

  interface IssueRef {
    provider?: ProviderName;
    key?: string;
    repo?: string;
    number?: number;
    /** For GitHub: the host the reference points at, github.com or an Enterprise host. */
    host?: string;
  }
}

declare class StaleSkipsReporter implements Reporter {
  constructor(options?: StaleSkips.Options);
  printsToStdio(): boolean;
  onBegin(config: FullConfig, suite: Suite): void;
  onEnd(result: FullResult): Promise<{ status?: FullResult['status'] } | undefined>;
  /** The report of the last run, after onEnd. */
  report?: StaleSkips.Report;

  static StaleSkipsReporter: typeof StaleSkipsReporter;
  static default: typeof StaleSkipsReporter;
}

// The building blocks, attached to the reporter class at run time. Declared
// in a namespace merged with the class so that both Reporter.analyze(...)
// and, from ESM, import { analyze } from 'stale-skips' type-check.
declare namespace StaleSkipsReporter {
  type Options = StaleSkips.Options;
  type Report = StaleSkips.Report;
  type Issue = StaleSkips.Issue;
  type MarkedTest = StaleSkips.MarkedTest;
  type IssueRef = StaleSkips.IssueRef;
  type Bucket = StaleSkips.Bucket;
  type FailOn = StaleSkips.FailOn;
  type ProviderName = StaleSkips.ProviderName;
  type Env = Record<string, string | undefined>;

  /** Find issue references in text. */
  function extractRefs(
    text: string,
    options?: { projects?: string[]; ignorePrefixes?: string[]; githubRepo?: string; githubRepoFromEnv?: string; githubHost?: string },
    context?: { comment?: boolean },
  ): StaleSkips.IssueRef[];
  /** Check options and fill in defaults. */
  function resolveOptions(options?: StaleSkips.Options, env?: Env): unknown;
  /** Find test files under paths and globs. */
  function findFiles(patterns: string[], cwd: string): string[];
  /** Scan test files for skips; pass the result of resolveOptions as config. */
  function scanFiles(files: string[], config: unknown, cwd?: string): unknown[];
  function scanSource(source: string, file: string, config: unknown): unknown[];
  /** Look issues up and bucket the entries from scanFiles. */
  function analyze(entries: unknown[], config: unknown, context?: { env?: Env; mode?: 'run' | 'list' | 'scan' }): Promise<StaleSkips.Report>;
  /** env: the environment whose credentials are masked out; default process.env. */
  function formatText(report: StaleSkips.Report, options?: { maxLines?: number; env?: Env }): string;
  function formatMarkdown(report: StaleSkips.Report, options?: { maxLines?: number; env?: Env }): string;
  function formatJson(report: StaleSkips.Report, options?: { env?: Env }): string;
  function writeReports(report: StaleSkips.Report, config: unknown, context?: { env?: Env; cwd?: string }): { written: string[]; problems: string[] };
  /** Hide credentials in text. */
  function mask(text: string, env?: Env): string;
}

export = StaleSkipsReporter;
