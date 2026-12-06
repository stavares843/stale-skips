import type { IssueRef, KeyContext, KeyOptions, RawRef } from './types';

// Prefixes that look like keys in prose but are standards, encodings, versions,
// browsers or platforms ("ISO-8601", "IOS-17"). A prefix in `projects` still wins.
export const NOT_PROJECTS = new Set([
  'ISO', 'IEC', 'UTF', 'UCS', 'SHA', 'MD', 'CRC', 'BASE', 'AES', 'RSA', 'DES', 'ECDSA', 'HMAC',
  'RFC', 'CVE', 'CWE', 'GHSA', 'ES', 'ECMA', 'IEEE', 'ANSI', 'ASCII', 'EN', 'DIN', 'NIST',
  'HTTP', 'HTTPS', 'TLS', 'SSL', 'IPV', 'IP', 'TCP', 'UDP', 'MP', 'H', 'PEP', 'WCAG', 'ARIA',
  'COVID', 'SARS', 'FY', 'Q1', 'Q2', 'Q3', 'Q4', 'H1', 'H2', 'GPT', 'WIN', 'X86', 'ARM',
  'PCI', 'SOC', 'GDPR', 'OWASP', 'CSS', 'HTML', 'TS', 'JS', 'NODE', 'V',
  'IE', 'IOS', 'E2E', 'K8S', 'WEBKIT', 'CHROME', 'FIREFOX', 'SAFARI', 'EDGE', 'ANDROID', 'MACOS',
]);

const KEY = /(?<![A-Za-z0-9_\-./#])([A-Z][A-Z0-9_]+)-(\d+)(?![A-Za-z0-9_]|[-.:]\d)/g;
const URL_RE = /https?:\/\/[^\s<>"'`)\]}]+/g;
// Issue numbers start at 1 and have no leading zero: "#0" and "#007" are not issues.
const OWNER_REPO = /(?<![\w./#-])([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)#([1-9]\d*)(?![\w])/g;
// Not "&#123;" and not a colour.
const BARE_NUMBER = /(?<![\w&/#])#([1-9]\d{0,6})(?![\w;])/g;
const CONTEXT_NUMBER = /\b(?:issues?|fix(?:es|ed)?|close[sd]?|resolve[sd]?|blocked\s+by|see|gh)(?:\s*:)?\s+#([1-9]\d{0,6})(?!\w)/gi;
const GH_KEY = /(?<![\w-])GH-([1-9]\d*)(?![\w])/g;

export function hostOf(value: string): string | undefined {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function trimUrl(url: string): string {
  // A sentence can end right after a URL.
  return url.replace(/[.,;:!?]+$/, '');
}

/** Read a URL as an issue reference, or return undefined. */
function refFromUrl(raw: string, ctx: KeyContext): IssueRef | undefined {
  let url: URL;
  try {
    url = new URL(trimUrl(raw));
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split('/').filter(Boolean);

  const githubHosts = new Set(['github.com', 'www.github.com']);
  if (ctx.githubHost) githubHosts.add(ctx.githubHost);
  if (githubHosts.has(host) && parts.length >= 4 && (parts[2] === 'issues' || parts[2] === 'pull') && /^[1-9]\d*$/.test(parts[3])) {
    return { provider: 'github', repo: `${parts[0]}/${parts[1]}`, number: Number(parts[3]), host: host === 'www.github.com' ? 'github.com' : host };
  }

  if (host === 'linear.app' && parts.length >= 3 && parts[1] === 'issue' && /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(parts[2])) {
    return { provider: 'linear', key: parts[2].toUpperCase() };
  }

  const browse = parts.indexOf('browse');
  if (browse !== -1 && /^[A-Z][A-Z0-9_]+-\d+$/.test(parts[browse + 1] || '')) {
    return { provider: 'jira', key: parts[browse + 1] };
  }
  const selected = url.searchParams.get('selectedIssue');
  if (selected && /^[A-Z][A-Z0-9_]+-\d+$/.test(selected)) return { provider: 'jira', key: selected };
  return undefined;
}

function prefixAccepted(prefix: string, ctx: KeyContext): boolean {
  if (ctx.projects) return ctx.projects.has(prefix);
  if (ctx.ignorePrefixes && ctx.ignorePrefixes.has(prefix)) return false;
  return !NOT_PROJECTS.has(prefix);
}

/** A list of key prefixes as an upper-case set, or undefined when not given. */
export function prefixSet(list: unknown, name: string): Set<string> | undefined {
  if (list === undefined || list === null) return undefined;
  if (!Array.isArray(list) || !list.every((p) => typeof p === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(p.trim()))) {
    throw new Error(`${name} must be an array of key prefixes, such as ['PROJ']`);
  }
  return new Set((list as string[]).map((p) => p.trim().toUpperCase()));
}

/** The provider an annotation type points bare keys at, if any. */
export function providerHint(type: unknown): 'jira' | 'linear' | undefined {
  return type === 'jira' || type === 'linear' ? type : undefined;
}

/** ref with the hint attached, unless it already names its provider. */
export function withHint(ref: IssueRef, hint: 'jira' | 'linear' | undefined): RawRef {
  return hint && !ref.provider ? { ...ref, hint } : ref;
}

/** A Playwright tag such as '@PROJ-123' without its '@'. */
export function stripAt(tag: string): string {
  return String(tag).replace(/^@/, '');
}

/**
 * Normalise extraction options once. An explicit githubRepo also turns on bare
 * #123; githubRepoFromEnv (GITHUB_REPOSITORY) is only a default repository.
 */
export function keyContext(options: KeyOptions | KeyContext = {}): KeyContext {
  if ((options as KeyContext).__keyContext) return options as KeyContext;
  const o = options as KeyOptions;
  if (o.githubRepo !== undefined && o.githubRepo !== null && !/^[\w.-]+\/[\w.-]+$/.test(String(o.githubRepo))) {
    throw new Error('githubRepo must look like owner/repo');
  }
  const fromEnv = o.githubRepoFromEnv && /^[\w.-]+\/[\w.-]+$/.test(String(o.githubRepoFromEnv)) ? String(o.githubRepoFromEnv) : undefined;
  return {
    __keyContext: true,
    projects: prefixSet(o.projects, 'projects'),
    ignorePrefixes: prefixSet(o.ignorePrefixes, 'ignorePrefixes'),
    githubRepo: o.githubRepo || fromEnv || undefined,
    bareNumbers: Boolean(o.githubRepo),
    githubHost: o.githubHost ? String(o.githubHost).toLowerCase() : undefined,
  };
}

// A github.com reference is written without its host; an Enterprise one with it.
function hostPrefix(ref: IssueRef): string {
  return ref.host && ref.host !== 'github.com' ? `${ref.host}/` : '';
}

/** A stable id, to deduplicate and key the cache. A non-github.com host is part of it. */
export function refId(ref: IssueRef): string {
  if (ref.provider === 'github') {
    return `github:${hostPrefix(ref)}${ref.repo || '?'}#${ref.number}`;
  }
  return `${ref.provider || 'key'}:${ref.key}`;
}

/**
 * Add ref unless one with the same id is there; then keep a provider hint the
 * earlier one lacked, so a reason's "PROJ-1" does not hide a 'linear' annotation.
 */
export function addRef(list: RawRef[], ref: RawRef): boolean {
  const id = refId(ref);
  const i = list.findIndex((r) => refId(r) === id);
  if (i === -1) {
    list.push(ref);
    return true;
  }
  if (ref.hint && !list[i].hint) list[i] = { ...list[i], hint: ref.hint };
  return false;
}

/** How a reference is written for people. */
export function refLabel(ref: IssueRef): string {
  if (ref.provider === 'github') {
    return ref.repo ? `${hostPrefix(ref)}${ref.repo}#${ref.number}` : `#${ref.number}`;
  }
  return ref.key as string;
}

/** Every issue reference in text, first seen first. A comment never gives a bare #123. */
export function extractRefs(
  text: unknown,
  options?: KeyOptions | KeyContext,
  { comment = false }: { comment?: boolean } = {},
): IssueRef[] {
  if (text === undefined || text === null) return [];
  const ctx = keyContext(options);
  let rest = String(text);
  const found: IssueRef[] = [];
  const host = ctx.githubHost || 'github.com';
  const github = (repo: string | undefined, n: string): IssueRef => ({ provider: 'github', repo, number: Number(n), host });

  // URLs first, cut out so their path segments are not read again.
  rest = rest.replace(URL_RE, (raw) => {
    const ref = refFromUrl(raw, ctx);
    if (ref && (ref.provider === 'github' || !ctx.projects || ctx.projects.has((ref.key as string).split('-')[0]))) {
      found.push(ref);
    }
    return ' ';
  });

  rest = rest.replace(OWNER_REPO, (_, owner: string, repo: string, n: string) => {
    found.push(github(`${owner}/${repo}`, n));
    return ' ';
  });

  for (const m of rest.matchAll(GH_KEY)) {
    if (ctx.projects && ctx.projects.has('GH')) continue; // a Jira project called GH
    found.push(github(ctx.githubRepo, m[1]));
  }

  if (!comment) {
    for (const m of rest.matchAll(CONTEXT_NUMBER)) found.push(github(ctx.githubRepo, m[1]));
    if (ctx.bareNumbers) {
      for (const m of rest.matchAll(BARE_NUMBER)) found.push(github(ctx.githubRepo, m[1]));
    }
  }

  for (const m of rest.matchAll(KEY)) {
    const prefix = m[1];
    if (prefix === 'GH' && !(ctx.projects && ctx.projects.has('GH'))) continue;
    if (!prefixAccepted(prefix, ctx)) continue;
    found.push({ provider: undefined, key: `${prefix}-${m[2]}` });
  }

  const seen = new Set<string>();
  return found.filter((ref) => {
    const id = refId(ref);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** The references in a Playwright tag such as '@PROJ-123'. */
export function refsFromTag(tag: string, options?: KeyOptions | KeyContext): IssueRef[] {
  return extractRefs(stripAt(tag), options);
}
