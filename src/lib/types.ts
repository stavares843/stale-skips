export type Bucket = 'stale' | 'resolved_not_fixed' | 'blocked' | 'untracked' | 'unknown';
export type FailOn = 'stale' | 'resolved_not_fixed' | 'untracked' | 'unknown';
export type ProviderName = 'jira' | 'linear' | 'github';
export type Env = Record<string, string | undefined>;
export type MarkerKind = 'skip' | 'fixme' | 'fail';
export type Mode = 'run' | 'list' | 'scan';

/**
 * Reporter and CLI options. Credentials are never options: they are read
 * from JIRA_EMAIL, JIRA_API_TOKEN, JIRA_PAT, LINEAR_API_KEY and GITHUB_TOKEN.
 */
export interface Options {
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
   * repository. true shows them there too; false leaves them out of every output.
   */
  includeTitles?: boolean;
  /** Also read the test files: comments next to skips, and runtime skips in list mode. Default true. */
  scanSources?: boolean;
  /** Tests listed per bucket in the printed summary and the markdown. Default 50. */
  maxLines?: number;
}

export type ErrorKind =
  | 'not_found' | 'no_access' | 'not_configured' | 'invalid' | 'other_host'
  | 'http' | 'network' | 'timeout' | 'budget' | 'not_sent';

export interface Issue {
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
  error?: { kind: ErrorKind; message: string };
}

export interface MarkedTest {
  bucket: Bucket;
  file: string;
  line?: number;
  column?: number;
  title: string;
  kind: MarkerKind;
  reason?: string;
  /** Issue ids, keys of Report.issues. */
  refs: string[];
  /** 'run' and 'list' come from Playwright, 'scan' from reading the file. */
  origin: Mode;
  projects?: string[];
  conditional?: boolean;
  condition?: string;
  allowed?: boolean;
  markerLine?: number;
}

export interface Counts {
  total: number;
  stale: number;
  resolved_not_fixed: number;
  blocked: number;
  untracked: number;
  unknown: number;
  allowedUntracked: number;
}

export interface Report {
  tool: 'stale-skips';
  version: 1;
  generatedAt: string;
  mode: Mode;
  shard?: { current: number; total: number };
  counts: Counts;
  /** Present when the time budget ran out: the labels of the issues left unchecked. */
  budget?: { totalTimeout: number; starved: string[] };
  failures: string[];
  notes: string[];
  issues: Issue[];
  tests: MarkedTest[];
  files?: number;
}

export interface IssueRef {
  provider?: ProviderName;
  key?: string;
  repo?: string;
  number?: number;
  /** For GitHub: the host the reference points at, github.com or an Enterprise host. */
  host?: string;
}

/** A reference with the provider an annotation type suggests for a bare key. */
export interface RawRef extends IssueRef {
  hint?: 'jira' | 'linear';
}

export interface KeyContext {
  __keyContext: true;
  projects?: Set<string>;
  ignorePrefixes?: Set<string>;
  githubRepo?: string;
  bareNumbers: boolean;
  githubHost?: string;
}

export interface KeyOptions {
  projects?: string[];
  ignorePrefixes?: string[];
  githubRepo?: string;
  githubRepoFromEnv?: string;
  githubHost?: string;
}

export type DoneStatusSets = Partial<Record<ProviderName, Set<string>>>;

/** Options after resolveOptions: checked, with defaults filled in. */
export interface Config {
  failOn: Set<FailOn>;
  allowUntracked: { count: number; globs: RegExp[]; patterns?: string[] };
  failOnLookupError: boolean;
  failOnBudget: boolean;
  projects?: string[];
  ignorePrefixes?: string[];
  linearTeams?: Set<string>;
  jiraProjects?: Set<string>;
  githubRepo?: string;
  githubHost?: string;
  doneStatuses?: Options['doneStatuses'];
  notFixedResolutions?: string[];
  jiraApiVersion: 2 | 3;
  annotationTypes: string[];
  timeout: number;
  totalTimeout: number;
  outputDir: string | false;
  cacheFile?: string;
  cacheTtl: number;
  stepSummary: boolean;
  includeTitles?: boolean;
  scanSources: boolean;
  maxLines: number;
  keys: KeyContext;
  doneStatusSets: DoneStatusSets;
  notFixedSet?: Set<string>;
  cwd: string;
}

/** A marked test before its issues are looked up, from a Playwright suite or a scan. */
export interface Entry {
  file: string;
  line?: number;
  column?: number;
  title: string;
  kind: MarkerKind;
  reason?: string;
  rawRefs: RawRef[];
  commentRefs?: RawRef[];
  scope?: { from: number; to: number };
  origin: Mode;
  projects?: string[];
  conditional?: boolean;
  condition?: string;
  markerLine?: number;
  loadTime?: boolean;
  testLine?: number;
}
