'use strict';

/**
 * Find issue references in free text: a skip reason, an annotation
 * description, a tag or a comment.
 *
 * A reference is one of:
 *   { provider: undefined, key: 'PROJ-123' }          Jira or Linear, routed later
 *   { provider: 'jira',    key: 'PROJ-123' }          a Jira /browse/ URL
 *   { provider: 'linear',  key: 'ENG-42' }            a linear.app URL
 *   { provider: 'github',  repo: 'owner/repo', number: 7 }
 *   { provider: 'github',  repo: undefined, number: 7 } a bare #7 with no default repo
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
]);

const KEY = /(?<![A-Za-z0-9_\-./#])([A-Z][A-Z0-9_]+)-(\d+)(?![A-Za-z0-9_]|[-.:]\d)/g;
const URL_RE = /https?:\/\/[^\s<>"'`)\]}]+/g;
const OWNER_REPO = /(?<![\w./#-])([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)#(\d+)(?![\w])/g;
// "#123" preceded by start, space or an opening bracket; not "&#123;" and not a colour.
const BARE_NUMBER = /(?<![\w&/#])#(\d{1,7})(?![\w;])/g;
const GH_KEY = /(?<![\w-])GH-(\d+)(?![\w])/g;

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
  if (githubHosts.has(host) && parts.length >= 4 && (parts[2] === 'issues' || parts[2] === 'pull') && /^\d+$/.test(parts[3])) {
    return { provider: 'github', repo: `${parts[0]}/${parts[1]}`, number: Number(parts[3]) };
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
 *   githubRepo: 'owner/repo'     the repository a bare #123 or GH-123 points at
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
  return {
    __keyContext: true,
    projects: upper(options.projects, 'projects'),
    ignorePrefixes: upper(options.ignorePrefixes, 'ignorePrefixes'),
    githubRepo: options.githubRepo || undefined,
    githubHost: options.githubHost ? String(options.githubHost).toLowerCase() : undefined,
  };
}

/** A stable id for a reference, used to deduplicate and to key the cache. */
function refId(ref) {
  if (ref.provider === 'github') return `github:${ref.repo || '?'}#${ref.number}`;
  return `${ref.provider || 'key'}:${ref.key}`;
}

/** How a reference is written for people. */
function refLabel(ref) {
  if (ref.provider === 'github') return ref.repo ? `${ref.repo}#${ref.number}` : `#${ref.number}`;
  return ref.key;
}

/**
 * Every issue reference in `text`, in first-seen order, without duplicates.
 */
function extractRefs(text, options) {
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
    found.push({ provider: 'github', repo: `${owner}/${repo}`, number: Number(n) });
    return ' ';
  });

  for (const m of rest.matchAll(GH_KEY)) {
    if (ctx.projects && ctx.projects.has('GH')) continue; // a Jira project called GH
    found.push({ provider: 'github', repo: ctx.githubRepo, number: Number(m[1]) });
  }

  for (const m of rest.matchAll(BARE_NUMBER)) {
    found.push({ provider: 'github', repo: ctx.githubRepo, number: Number(m[1]) });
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

module.exports = { extractRefs, refsFromTag, keyContext, refId, refLabel, hostOf, NOT_PROJECTS };
