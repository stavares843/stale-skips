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

export interface ProviderOptions {
  jiraApiVersion?: number | string;
  githubHost?: string;
  keys?: Partial<KeyContext>;
}

export interface Provider {
  name: ProviderName;
  label: string;
  configured: boolean;
  /** Jira only: JIRA_BASE_URL is set, so the user means Jira, configured or not. */
  present?: boolean;
  missing?: string;
  identity?: string;
  webHost?: string;
  urlFor?: (ref: IssueRef) => string | undefined;
  judge?: (raw: RawIssue, options?: JudgeOptions) => Judged;
  lookup?: (ref: IssueRef, context: { request: RequestFn }) => Promise<RawIssue>;
}
