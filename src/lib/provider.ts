import type { RequestFn } from './http';
import type { IssueRef, KeyContext, ProviderName } from './types';

/** What a provider answered, as the cache keeps it; done is judged later. */
export interface RawIssue {
  status: string;
  title?: string;
  url?: string;
  /** Jira status category key. */
  category?: string;
  /** Jira resolution name. */
  resolution?: string;
  /** GitHub state_reason. */
  stateReason?: string;
  pullRequest?: boolean;
  merged?: boolean;
  /** Linear workflow state type. */
  type?: string;
}

export interface Judged {
  done: boolean;
  notFixed: boolean;
  resolution: string | undefined;
}

export interface JudgeOptions {
  doneStatuses?: Set<string>;
  notFixedResolutions?: Set<string>;
}

/**
 * A provider's judge: doneStatuses, when given, decide whether the issue is resolved,
 * else resolvedByDefault; outcome then tells a fix from a close without one.
 */
export function makeJudge(
  resolvedByDefault: (raw: RawIssue) => boolean,
  outcome: (raw: RawIssue, options: JudgeOptions) => Judged,
): (raw: RawIssue, options?: JudgeOptions) => Judged {
  return (raw, options = {}) => {
    const resolved = options.doneStatuses ? options.doneStatuses.has(String(raw.status).toLowerCase()) : resolvedByDefault(raw);
    return resolved ? outcome(raw, options) : { done: false, notFixed: false, resolution: undefined };
  };
}

/** A resolved issue's verdict. */
export function closed(resolution: string | undefined, notFixed: boolean): Judged {
  return { done: !notFixed, notFixed, resolution };
}

export interface ProviderOptions {
  jiraApiVersion?: number;
  githubHost?: string;
  keys?: Partial<KeyContext>;
}

interface ProviderBase {
  name: ProviderName;
  label: string;
  /** Jira only: JIRA_BASE_URL is set, so the user means Jira, configured or not. */
  present?: boolean;
}

/** A provider that can look issues up. */
export interface ConfiguredProvider extends ProviderBase {
  configured: true;
  missing?: undefined;
  /** What the cache keys answers by: the site, never a credential. */
  identity: string;
  urlFor?: (ref: IssueRef) => string | undefined;
  judge: (raw: RawIssue, options?: JudgeOptions) => Judged;
  lookup: (ref: IssueRef, context: { request: RequestFn }) => Promise<RawIssue>;
}

/** A provider missing its settings; missing says which. */
export interface UnconfiguredProvider extends ProviderBase {
  configured: false;
  missing: string;
  identity?: undefined;
  urlFor?: undefined;
  judge?: undefined;
  lookup?: undefined;
}

export type Provider = ConfiguredProvider | UnconfiguredProvider;
