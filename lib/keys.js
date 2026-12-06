'use strict';

/**
 * Find issue references in free text: a skip reason, an annotation
 * description, a tag or a comment.
 *
 * A reference is one of:
 *   { provider: undefined, key: 'PROJ-123' }          Jira or Linear, routed later
 *   { provider: 'jira',    key: 'PROJ-123' }          a Jira /browse/ URL
 *   { provider: 'linear',  key: 'ENG-42' }            a linear.app URL
 *   { provider: 'github',  repo: 'owner/repo', number: 7, host: 'github.com' }
 *   { provider: 'github',  repo: undefined, number: 7 } "issue #7" with no default repo
 *
 * A bare "#7" is read only when a word in front of it says it is an issue
 * ("issue #7", "fixes #7", "closes #7", "blocked by #7", "see #7", "gh #7"),
 * or when githubRepo was passed explicitly. "step #1", "shard #2" and "#333"
 * are not issues, and GITHUB_REPOSITORY alone does not change that. Comments
 * never give a bare "#7": there only owner/repo#7 and URLs count.
 */

// Prefixes that look like issue keys in prose but are standards, encodings,
// algorithms or versions. "ISO-8601", "UTF-8" and "SHA-256" are the usual
// offenders. A prefix listed in `projects` is accepted even if it is here.
const NOT_PROJECTS = new Set([
  'ISO', 'IEC', 'UTF', 'UCS', 'SHA', 'MD', 'CRC', 'BASE', 'AES', 'RSA', 'DES', 'ECDSA', 'HMAC',
  'RFC', 'CVE', 'CWE', 'GHSA', 'ES', 'ECMA', 'IEEE', 'ANSI', 'ASCII', 'EN', 'DIN', 'NIST',
  'HTTP', 'HTTPS', 'TLS', 'SSL', 'IPV', 'IP', 'TCP', 'UDP', 'MP', 'H', 'PEP', 'WCAG', 'ARIA',
  'COVID', 'SARS', 'FY', 'Q1', 'Q2', 'Q3', 'Q4', 'H1', 'H2', 'GPT', 'WIN', 'X86', 'ARM',
  'PCI', 'SOC', 'GDPR', 'OWASP', 'CSS', 'HTML', 'TS', 'JS', 'NODE', 'V',
  // Browsers, platforms and test kinds: "WEBKIT-2" or "IOS-17" in a skip
  // reason is a version or a target, not a ticket. Some of these can be real
  // project keys too; list them in `projects` to accept them.
  'IE', 'IOS', 'E2E', 'K8S', 'WEBKIT', 'CHROME', 'FIREFOX', 'SAFARI', 'EDGE', 'ANDROID', 'MACOS',
]);

const KEY = /(?<![A-Za-z0-9_\-./#])([A-Z][A-Z0-9_]+)-(\d+)(?![A-Za-z0-9_]|[-.:]\d)/g;
const URL_RE = /https?:\/\/[^\s<>"'`)\]}]+/g;
// Issue numbers start at 1 and have no leading zero: "#0" and "#007" are not issues.
const OWNER_REPO = /(?<![\w./#-])([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)#([1-9]\d*)(?![\w])/g;
// "#123" preceded by start, space or an opening bracket; not "&#123;" and not a colour.
const BARE_NUMBER = /(?<![\w&/#])#([1-9]\d{0,6})(?![\w;])/g;
// "#123" after a word that says it is an issue.
const CONTEXT_NUMBER = /\b(?:issues?|fix(?:es|ed)?|close[sd]?|resolve[sd]?|blocked\s+by|see|gh)(?:\s*:)?\s+#([1-9]\d{0,6})(?!\w)/gi;
const GH_KEY = /(?<![\w-])GH-([1-9]\d*)(?![\w])/g;

function hostOf(value) {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function trimUrl(url) {
  // A sentence can end right after a URL: drop trailing punctuation.
  return url.replace(/[.,;:!?]+$/, '');
}

/** Read a URL as an issue reference, or return undefined. */
function refFromUrl(raw, ctx) {
  let url;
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

function prefixAccepted(prefix, ctx) {
  if (ctx.projects) return ctx.projects.has(prefix);
  if (ctx.ignorePrefixes && ctx.ignorePrefixes.has(prefix)) return false;
  return !NOT_PROJECTS.has(prefix);
}

/**
 * Normalise extraction options once.
 *   projects: ['PROJ', 'ENG']    only these key prefixes are accepted
 *   ignorePrefixes: ['TICKET']   more prefixes that are never keys
 *   githubRepo: 'owner/repo'     the repository a bare #123 or GH-123 points at;
 *                                passing it also turns on bare #123 without a context word
 *   githubRepoFromEnv: 'owner/repo' the same from GITHUB_REPOSITORY: a default
 *                                repository only, bare numbers still need a context word
 *   githubHost: 'github.example.com' a GitHub Enterprise host for issue URLs
 */
function keyContext(options = {}) {
  if (options.__keyContext) return options;
  const upper = (list, name) => {
    if (list === undefined || list === null) return undefined;
    if (!Array.isArray(list) || !list.every((p) => typeof p === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(p.trim()))) {
      throw new Error(`${name} must be an array of key prefixes, such as ['PROJ']`);
    }
    return new Set(list.map((p) => p.trim().toUpperCase()));
  };
  if (options.githubRepo !== undefined && options.githubRepo !== null && !/^[\w.-]+\/[\w.-]+$/.test(String(options.githubRepo))) {
    throw new Error('githubRepo must look like owner/repo');
  }
  const fromEnv = options.githubRepoFromEnv && /^[\w.-]+\/[\w.-]+$/.test(String(options.githubRepoFromEnv)) ? String(options.githubRepoFromEnv) : undefined;
  return {
    __keyContext: true,
    projects: upper(options.projects, 'projects'),
    ignorePrefixes: upper(options.ignorePrefixes, 'ignorePrefixes'),
    githubRepo: options.githubRepo || fromEnv || undefined,
    bareNumbers: Boolean(options.githubRepo),
    githubHost: options.githubHost ? String(options.githubHost).toLowerCase() : undefined,
  };
}

/**
 * A stable id for a reference, used to deduplicate and to key the cache.
 * A GitHub reference on a host other than github.com carries the host, so
 * the same owner/repo#7 on two hosts are two issues.
 */
function refId(ref) {
  if (ref.provider === 'github') {
    const host = ref.host && ref.host !== 'github.com' ? `${ref.host}/` : '';
    return `github:${host}${ref.repo || '?'}#${ref.number}`;
  }
  return `${ref.provider || 'key'}:${ref.key}`;
}

/**
 * Add ref to list unless a reference with the same id is there. When it is,
 * a provider hint (from a 'jira' or 'linear' annotation) the earlier one
 * lacked is kept, so "PROJ-1" in a reason does not hide the hint of a
 * { type: 'linear', description: 'PROJ-1' } annotation. Returns true when
 * ref was added.
 */
function addRef(list, ref) {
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
function refLabel(ref) {
  if (ref.provider === 'github') {
    const host = ref.host && ref.host !== 'github.com' ? `${ref.host}/` : '';
    return ref.repo ? `${host}${ref.repo}#${ref.number}` : `#${ref.number}`;
  }
  return ref.key;
}

/**
 * Every issue reference in `text`, in first-seen order, without duplicates.
 * With { comment: true } the text is a source comment, where a bare #123 is
 * never read.
 */
function extractRefs(text, options, { comment = false } = {}) {
  if (text === undefined || text === null) return [];
  const ctx = keyContext(options);
  let rest = String(text);
  const found = [];

  // URLs first, then cut them out so their path segments are not read again.
  rest = rest.replace(URL_RE, (raw) => {
    const ref = refFromUrl(raw, ctx);
    if (ref && (ref.provider === 'github' || !ctx.projects || ctx.projects.has(ref.key.split('-')[0]))) {
      found.push(ref);
    }
    return ' ';
  });

  rest = rest.replace(OWNER_REPO, (_, owner, repo, n) => {
    found.push({ provider: 'github', repo: `${owner}/${repo}`, number: Number(n), host: ctx.githubHost || 'github.com' });
    return ' ';
  });

  for (const m of rest.matchAll(GH_KEY)) {
    if (ctx.projects && ctx.projects.has('GH')) continue; // a Jira project called GH
    found.push({ provider: 'github', repo: ctx.githubRepo, number: Number(m[1]), host: ctx.githubHost || 'github.com' });
  }

  if (!comment) {
    for (const m of rest.matchAll(CONTEXT_NUMBER)) {
      found.push({ provider: 'github', repo: ctx.githubRepo, number: Number(m[1]), host: ctx.githubHost || 'github.com' });
    }
    if (ctx.bareNumbers) {
      for (const m of rest.matchAll(BARE_NUMBER)) {
        found.push({ provider: 'github', repo: ctx.githubRepo, number: Number(m[1]), host: ctx.githubHost || 'github.com' });
      }
    }
  }

  for (const m of rest.matchAll(KEY)) {
    const prefix = m[1];
    if (prefix === 'GH' && !(ctx.projects && ctx.projects.has('GH'))) continue;
    if (!prefixAccepted(prefix, ctx)) continue;
    found.push({ provider: undefined, key: `${prefix}-${m[2]}` });
  }

  const seen = new Set();
  return found.filter((ref) => {
    const id = refId(ref);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** The references in a Playwright tag such as '@PROJ-123'. Other tags give none. */
function refsFromTag(tag, options) {
  const text = String(tag).replace(/^@/, '');
  return extractRefs(text, options);
}

module.exports = { extractRefs, refsFromTag, keyContext, refId, refLabel, addRef, hostOf, NOT_PROJECTS };
