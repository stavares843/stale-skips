import fs = require('node:fs');
import path = require('node:path');
import { extractRefs, addRef, providerHint, withHint, stripAt } from './keys';
import { globToRegExp, hasGlobChars } from './glob';
import { displayPath } from './paths';
import { DEFAULTS } from './options';
import type { Config, Entry, MarkerKind, RawRef } from './types';
import { errorCode } from './errors';

// Not a parser: a small tokenizer that knows strings, templates, comments and
// regexes well enough to find calls in any test framework's files without running them.

export interface Token {
  type: 'id' | 'num' | 'str' | 'tpl' | 'regex' | 'punc' | 'jsx';
  value: string;
  start: number;
  end: number;
}

interface Comment {
  value: string;
  start: number;
  end: number;
}

interface Span {
  from: number;
  to: number;
}

interface CalleeInfo {
  marker?: MarkerKind;
  hook?: boolean;
  context?: 'describe' | 'test';
  chained?: boolean;
  skipIf?: boolean;
  runIf?: boolean;
  xPrefixed?: boolean;
  playwrightStyle?: boolean;
}

interface Call {
  open: number;
  close: number;
  start: number;
  name: string;
  info: CalleeInfo;
  args: Span[];
  chainedArgs?: Span[];
  chainedOpen?: number;
  chainedClose?: number;
}

interface CallContext {
  title: string;
  details: Span | undefined;
  kind: CalleeInfo['context'];
  line: number;
}

interface RefText {
  text: string;
  hint?: 'jira' | 'linear';
  comment?: boolean;
}

interface Enclosing {
  call: Call;
  fnDepth: number;
  insideIf: boolean;
}

/** A scanned skip: an Entry plus what list mode needs to place it. */
export type ScanEntry = Entry & { line: number; column: number; commentRefs: RawRef[]; loadTime: boolean };

const KEYWORDS_BEFORE_EXPRESSION = new Set([
  'return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await',
]);

function lineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') starts.push(i + 1);
  return starts;
}

function lineAt(starts: number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };

/**
 * Split source into tokens, comments apart. jsx is off for TypeScript, where "<T>x" is an
 * assertion; a JSX element is one token, so an apostrophe in its text starts nothing.
 */
export function tokenize(src: string, { jsx = true }: { jsx?: boolean } = {}): { tokens: Token[]; comments: Comment[] } {
  const tokens: Token[] = [];
  const comments: Comment[] = [];
  let i = 0;
  const n = src.length;

  const prevSignificant = (): Token | undefined => tokens[tokens.length - 1];

  function regexAllowed(): boolean {
    const p = prevSignificant();
    if (!p) return true;
    if (p.type === 'punc') return p.value !== ')' && p.value !== ']';
    if (p.type === 'id') return KEYWORDS_BEFORE_EXPRESSION.has(p.value);
    return false;
  }

  // Skip a ${ ... } part from after "${"; returns the position after its "}".
  function skipTemplateExpression(pos: number): number {
    let depth = 1;
    while (pos < n) {
      const c = src[pos];
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) return pos + 1;
      } else if (c === '\'' || c === '"') {
        pos = readString(pos).end;
        continue;
      } else if (c === '`') {
        pos = readTemplate(pos).end;
        continue;
      } else if (c === '/' && src[pos + 1] === '/') {
        while (pos < n && src[pos] !== '\n') pos++;
        continue;
      } else if (c === '/' && src[pos + 1] === '*') {
        const close = src.indexOf('*/', pos + 2);
        pos = close === -1 ? n : close + 2;
        continue;
      }
      pos++;
    }
    return n;
  }

  function readString(start: number): { ok: true; value: string; end: number } | { ok: false; end: number } {
    const quote = src[start];
    let pos = start + 1;
    let value = '';
    while (pos < n) {
      const c = src[pos];
      if (c === '\\') {
        const next = src[pos + 1];
        if (next === '\n') value += '';
        else value += ESCAPES[next] !== undefined ? ESCAPES[next] : next;
        pos += 2;
        continue;
      }
      if (c === quote) return { value, end: pos + 1, ok: true };
      // A quote cannot span lines: this was an apostrophe, a lone punctuation mark.
      if (c === '\n') return { ok: false, end: start + 1 };
      value += c;
      pos++;
    }
    return { ok: false, end: start + 1 };
  }

  function readTemplate(start: number): { value: string; end: number } {
    let pos = start + 1;
    while (pos < n) {
      const c = src[pos];
      if (c === '\\') {
        pos += 2;
        continue;
      }
      if (c === '`') return { value: src.slice(start + 1, pos), end: pos + 1 };
      if (c === '$' && src[pos + 1] === '{') {
        pos = skipTemplateExpression(pos + 2);
        continue;
      }
      pos++;
    }
    return { value: src.slice(start + 1), end: n };
  }

  // A JSX tag starting at pos, or undefined when it is not one.
  function readTag(pos: number): { end: number; kind: 'open' | 'close' | 'self' } | undefined {
    let p = pos + 1;
    const ws = () => {
      while (p < n && /\s/.test(src[p])) p++;
    };
    const name = () => {
      const m = /^[A-Za-z_$][\w$.:-]*/.exec(src.slice(p, p + 200));
      if (!m) return '';
      p += m[0].length;
      return m[0];
    };
    const closing = src[p] === '/';
    if (closing) p++;
    ws();
    const tag = name();
    ws();
    if (closing) return src[p] === '>' ? { end: p + 1, kind: 'close' } : undefined;
    if (!tag && src[p] !== '>') return undefined;
    while (p < n) {
      ws();
      if (src[p] === '/' && src[p + 1] === '>') return { end: p + 2, kind: 'self' };
      if (src[p] === '>') return { end: p + 1, kind: 'open' };
      if (src[p] === '{') {
        p = skipTemplateExpression(p + 1);
        continue;
      }
      if (!tag || !name()) return undefined;
      ws();
      if (src[p] !== '=') continue;
      p++;
      ws();
      if (src[p] === '"' || src[p] === '\'') {
        const close = src.indexOf(src[p], p + 1);
        if (close === -1) return undefined;
        p = close + 1;
      } else if (src[p] === '{') {
        p = skipTemplateExpression(p + 1);
      } else return undefined;
    }
    return undefined;
  }

  // A whole JSX element starting at start: the position after it, or -1.
  function readJsx(start: number): number {
    let pos = start;
    let depth = 0;
    while (pos < n) {
      const tag = readTag(pos);
      if (!tag) return -1;
      if (tag.kind === 'open') depth++;
      else if (tag.kind === 'close') depth--;
      pos = tag.end;
      if (depth <= 0) return pos;
      // Text and {expressions} up to the next tag.
      while (pos < n && src[pos] !== '<') {
        if (src[pos] === '{') pos = skipTemplateExpression(pos + 1);
        else pos++;
      }
    }
    return -1;
  }

  while (i < n) {
    const c = src[i];
    if (jsx && c === '<' && /[A-Za-z_$>]/.test(src[i + 1] || '') && regexAllowed()) {
      const end = readJsx(i);
      if (end !== -1) {
        tokens.push({ type: 'jsx', value: src.slice(i, end), start: i, end });
        i = end;
        continue;
      }
    }
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v' || c === '﻿' || c === ' ') {
      i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      comments.push({ value: src.slice(i + 2, stop), start: i, end: stop });
      i = stop;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const stop = close === -1 ? n : close + 2;
      comments.push({ value: src.slice(i + 2, close === -1 ? n : close), start: i, end: stop });
      i = stop;
      continue;
    }
    if (c === '\'' || c === '"') {
      const s = readString(i);
      if (s.ok) tokens.push({ type: 'str', value: s.value, start: i, end: s.end });
      else tokens.push({ type: 'punc', value: c, start: i, end: i + 1 });
      i = s.end;
      continue;
    }
    if (c === '`') {
      const t = readTemplate(i);
      tokens.push({ type: 'tpl', value: t.value, start: i, end: t.end });
      i = t.end;
      continue;
    }
    if (/[A-Za-z_$]/.test(c) || c.charCodeAt(0) > 127) {
      let j = i + 1;
      while (j < n && (/[\w$]/.test(src[j]) || src.charCodeAt(j) > 127)) j++;
      tokens.push({ type: 'id', value: src.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(src[j])) j++;
      tokens.push({ type: 'num', value: src.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    if (c === '/' && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      let ok = false;
      while (j < n && src[j] !== '\n') {
        const d = src[j];
        if (d === '\\') {
          j += 2;
          continue;
        }
        if (inClass) {
          if (d === ']') inClass = false;
        } else if (d === '[') inClass = true;
        else if (d === '/') {
          ok = true;
          break;
        }
        j++;
      }
      if (ok) {
        j++;
        while (j < n && /[a-z]/i.test(src[j])) j++;
        tokens.push({ type: 'regex', value: src.slice(i, j), start: i, end: j });
        i = j;
        continue;
      }
    }
    if (c === '=' && src[i + 1] === '>') {
      tokens.push({ type: 'punc', value: '=>', start: i, end: i + 2 });
      i += 2;
      continue;
    }
    if (c === '?' && src[i + 1] === '.' && !/[0-9]/.test(src[i + 2] || '')) {
      tokens.push({ type: 'punc', value: '.', start: i, end: i + 2 });
      i += 2;
      continue;
    }
    tokens.push({ type: 'punc', value: c, start: i, end: i + 1 });
    i++;
  }
  return { tokens, comments };
}

/** For every bracket token, the index of its partner; for every token, its innermost enclosing opener. */
function matchBrackets(tokens: Token[]): { match: number[]; parent: number[] } {
  const match: number[] = new Array(tokens.length).fill(-1);
  const parent: number[] = new Array(tokens.length).fill(-1);
  const stack: number[] = [];
  const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    parent[i] = stack.length ? stack[stack.length - 1] : -1;
    if (t.type !== 'punc') continue;
    if (t.value === '(' || t.value === '[' || t.value === '{') stack.push(i);
    else if (pairs[t.value]) {
      // Unbalanced input: unwind to the nearest opener of the right kind.
      let k = stack.length - 1;
      while (k >= 0 && tokens[stack[k]].value !== pairs[t.value]) k--;
      if (k < 0) continue;
      const open = stack[k];
      stack.length = k;
      match[open] = i;
      match[i] = open;
      parent[i] = stack.length ? stack[stack.length - 1] : -1;
    }
  }
  return { match, parent };
}

const ROOTS = new Set(['test', 'it', 'describe', 'context', 'specify', 'suite', 'xit', 'xtest', 'xdescribe', 'xcontext', 'xspecify']);
const MODIFIERS = new Set(['describe', 'only', 'skip', 'fixme', 'fail', 'failing', 'serial', 'parallel', 'concurrent', 'sequential', 'skipIf', 'runIf', 'each', 'todo']);
const DESCRIBE_WORDS = new Set(['describe', 'context', 'suite', 'xdescribe', 'xcontext']);
const HOOKS = new Set(['beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'before', 'after', 'step']);

/** The dotted callee name ending at token index end (inclusive), and where it starts. */
function calleeBefore(tokens: Token[], end: number): { parts: string[]; start: number } | undefined {
  const parts: string[] = [];
  let i = end;
  while (i >= 0 && tokens[i].type === 'id') {
    parts.unshift(tokens[i].value);
    if (i >= 2 && tokens[i - 1].type === 'punc' && tokens[i - 1].value === '.' && tokens[i - 2].type === 'id') i -= 2;
    else break;
  }
  if (!parts.length) return undefined;
  // "foo.test.skip(": a member of something else; "function test(": a declaration.
  const before = tokens[i - 1];
  if (before && before.type === 'punc' && before.value === '.') return undefined;
  if (before && before.type === 'id' && (before.value === 'function' || before.value === 'class')) return undefined;
  return { parts, start: i };
}

/** Split the tokens between an opener and its partner at top-level commas. */
function splitArgs(tokens: Token[], open: number, close: number, match: number[]): Span[] {
  const args: Span[][] = [];
  let cur: Span[] = [];
  for (let i = open + 1; i < close; i++) {
    const t = tokens[i];
    if (t.type === 'punc' && (t.value === '(' || t.value === '[' || t.value === '{') && match[i] > i) {
      cur.push({ from: i, to: match[i] });
      i = match[i];
      continue;
    }
    if (t.type === 'punc' && t.value === ',') {
      args.push(cur);
      cur = [];
      continue;
    }
    cur.push({ from: i, to: i });
  }
  if (cur.length) args.push(cur);
  return args.map((spans) => ({ from: spans[0].from, to: spans[spans.length - 1].to }));
}

function argTokens(tokens: Token[], arg: Span): Token[] {
  return tokens.slice(arg.from, arg.to + 1);
}

function stringValue(tokens: Token[], arg: Span | undefined): string | undefined {
  if (!arg || arg.from !== arg.to) {
    // 'a' + 'b' and similar: join the literal parts.
    if (!arg) return undefined;
    const parts = argTokens(tokens, arg);
    if (parts.every((t) => t.type === 'str' || t.type === 'tpl' || (t.type === 'punc' && t.value === '+'))) {
      return parts.filter((t) => t.type !== 'punc').map((t) => t.value).join('');
    }
    return undefined;
  }
  const t = tokens[arg.from];
  return t.type === 'str' || t.type === 'tpl' ? t.value : undefined;
}

function isFunctionArg(tokens: Token[], arg: Span): boolean {
  const ts = argTokens(tokens, arg);
  if (ts.some((t) => t.type === 'id' && t.value === 'function')) return true;
  return ts.some((t) => t.type === 'punc' && t.value === '=>');
}

function sourceText(src: string, tokens: Token[], arg: Span): string {
  return src.slice(tokens[arg.from].start, tokens[arg.to].end).replace(/\s+/g, ' ').trim();
}

/** Tags and issue annotation descriptions written in a test's options object. */
function detailsRefsText(tokens: Token[], arg: Span | undefined, match: number[], annotationTypes: string[]): RefText[] {
  if (!arg) return [];
  const out: RefText[] = [];
  for (let i = arg.from; i <= arg.to; i++) {
    const t = tokens[i];
    if (!(t.type === 'punc' && t.value === '{' && match[i] > i)) continue;
    const close = match[i];
    const props: Record<string, string> = {};
    for (let j = i + 1; j < close; j++) {
      const k = tokens[j];
      if ((k.type === 'id' || k.type === 'str') && tokens[j + 1] && tokens[j + 1].value === ':') {
        const v = tokens[j + 2];
        if (v && (v.type === 'str' || v.type === 'tpl')) props[k.value] = v.value;
        if (k.value === 'tag' && v) {
          if (v.type === 'str' || v.type === 'tpl') out.push({ text: stripAt(v.value) });
          else if (v.value === '[' && match[j + 2] > j + 2) {
            for (let m = j + 3; m < match[j + 2]; m++) {
              if (tokens[m].type === 'str' || tokens[m].type === 'tpl') out.push({ text: stripAt(tokens[m].value) });
            }
          }
        }
      }
      if (tokens[j].value === '{' && match[j] > j) j = match[j];
    }
    if (props.type && annotationTypes.includes(props.type) && props.description) {
      out.push({ text: props.description, hint: providerHint(props.type) });
    }
  }
  return out;
}

/** "@PROJ-1" style tags written inside a title. */
function titleTagText(title: string | undefined): RefText[] {
  if (!title) return [];
  return (String(title).match(/@\S+/g) || []).map((t) => ({ text: stripAt(t) }));
}

/** Classify a call by its callee. Returns undefined for calls of no interest. */
function classifyCallee(parts: string[]): CalleeInfo | undefined {
  const root = parts[0];
  if (root === 'this' && parts.length === 2 && parts[1] === 'skip') return { marker: 'skip' };
  if (!ROOTS.has(root)) return undefined;
  const rest = parts.slice(1);
  if (!rest.every((p) => MODIFIERS.has(p))) {
    if (rest.length === 1 && HOOKS.has(rest[0])) return { hook: true };
    return undefined;
  }
  const isDescribe = DESCRIBE_WORDS.has(root) || rest.includes('describe');
  if (rest.includes('todo')) return { context: isDescribe ? 'describe' : 'test' };
  let marker: MarkerKind | undefined;
  if (root === 'xit' || root === 'xtest' || root === 'xspecify' || root === 'xdescribe' || root === 'xcontext') marker = 'skip';
  else if (rest.includes('skip') || rest.includes('skipIf')) marker = 'skip';
  else if (rest.includes('fixme')) marker = 'fixme';
  else if (rest.includes('fail') || rest.includes('failing')) marker = 'fail';
  const chained = rest.includes('skipIf') || rest.includes('runIf') || rest.includes('each');
  return {
    marker,
    context: isDescribe ? 'describe' : 'test',
    chained,
    skipIf: rest.includes('skipIf'),
    runIf: rest.includes('runIf'),
    xPrefixed: root.startsWith('x'),
    playwrightStyle: root === 'test',
  };
}

function conditionOf(tokens: Token[], arg: Span | undefined): 'none' | 'never' | 'function' | 'expression' {
  if (!arg) return 'none';
  if (arg.from === arg.to) {
    const t = tokens[arg.from];
    if (t.type === 'id' && t.value === 'true') return 'none';
    if (t.type === 'id' && t.value === 'false') return 'never';
  }
  return isFunctionArg(tokens, arg) ? 'function' : 'expression';
}

/** A file's tokens and the indexes every step below reads. */
interface Source {
  src: string;
  tokens: Token[];
  comments: Comment[];
  match: number[];
  parent: number[];
  starts: number[];
  line: (pos: number) => number;
}

/** The calls of interest, keyed by the index of their "(", and the chained calls by their second "(". */
interface Calls {
  byOpen: Map<number, Call>;
  byChainedOpen: Map<number, Call>;
}

function readSource(src: string, file: string): Source {
  const { tokens, comments } = tokenize(src, { jsx: !/\.[cm]?ts$/.test(String(file)) });
  const { match, parent } = matchBrackets(tokens);
  const starts = lineStarts(src);
  return { src, tokens, comments, match, parent, starts, line: (pos) => lineAt(starts, pos) };
}

function findCalls({ tokens, match }: Source): Calls {
  const byOpen = new Map<number, Call>();
  const byChainedOpen = new Map<number, Call>();
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (!(t.type === 'punc' && t.value === '(' && match[i] > i)) continue;
    const callee = calleeBefore(tokens, i - 1);
    if (!callee) continue;
    const info = classifyCallee(callee.parts);
    if (!info) continue;
    const args = splitArgs(tokens, i, match[i], match);
    const call: Call = { open: i, close: match[i], start: callee.start, name: callee.parts.join('.'), info, args };
    if (info.chained && tokens[match[i] + 1] && tokens[match[i] + 1].value === '(' && match[match[i] + 1] > 0) {
      const o = match[i] + 1;
      call.chainedArgs = splitArgs(tokens, o, match[o], match);
      call.chainedOpen = o;
      call.chainedClose = match[o];
      byChainedOpen.set(o, call);
    }
    byOpen.set(i, call);
  }
  return { byOpen, byChainedOpen };
}

/** The title and options of a test-like call, used as context. */
function contextOf(s: Source, call: Call): CallContext | undefined {
  const args = call.chainedArgs || call.args;
  const title = stringValue(s.tokens, args[0]);
  if (title === undefined) return undefined;
  const details = args.length >= 3 ? args[1] : undefined;
  return { title, details, kind: call.info.context, line: s.line(s.tokens[call.start].start) };
}

/**
 * The calls whose arguments contain a token, innermost first, with the function
 * bodies between each and the token, and whether an if/else wraps it.
 */
function enclosing({ tokens, match, parent }: Source, calls: Calls, index: number): { up: Enclosing[]; topFnDepth: number; insideIf: boolean } {
  const out: Enclosing[] = [];
  let p = parent[index];
  let fnDepth = 0;
  let insideIf = false;
  while (p !== -1) {
    const tok = tokens[p];
    if (tok.value === '{') {
      const before = tokens[p - 1];
      if (before && before.value === ')' && match[p - 1] >= 0) {
        const kw = tokens[match[p - 1] - 1];
        if (kw && kw.type === 'id' && ['if', 'for', 'while', 'switch', 'catch'].includes(kw.value)) {
          if (kw.value === 'if') insideIf = true;
        } else fnDepth++;
      } else if (before && before.value === '=>') fnDepth++;
      else if (before && before.type === 'id' && before.value === 'else') insideIf = true;
    }
    if (tok.value === '(') {
      const owner = calls.byOpen.get(p) || calls.byChainedOpen.get(p);
      if (owner) {
        out.push({ call: owner, fnDepth, insideIf: out.length === 0 ? insideIf : false });
        fnDepth = 0;
      } else {
        const kw = tokens[p - 1];
        if (kw && kw.type === 'id' && kw.value === 'if') insideIf = true;
      }
    }
    p = parent[p];
  }
  // A one-line "if (x) test.skip()" has no block to walk through.
  const prev = index > 0 ? tokens[index - 1] : undefined;
  if (prev && prev.value === ')' && match[index - 1] >= 0) {
    const kw = tokens[match[index - 1] - 1];
    if (kw && kw.type === 'id' && kw.value === 'if') insideIf = true;
  }
  if (prev && prev.type === 'id' && prev.value === 'else') insideIf = true;
  return { up: out, topFnDepth: fnDepth, insideIf };
}

/** The token index of the block a function argument opens, or -1. */
function bodyOpen({ tokens, match }: Source, arg: Span | undefined): number {
  if (!arg || !isFunctionArg(tokens, arg)) return -1;
  for (let i = arg.from; i <= arg.to; i++) {
    const t = tokens[i];
    if (t.type === 'punc' && t.value === '=>') {
      const next = tokens[i + 1];
      return next && next.value === '{' && i + 1 <= arg.to ? i + 1 : -1;
    }
    if (t.type === 'id' && t.value === 'function') {
      let j = i + 1;
      while (j <= arg.to && tokens[j].value !== '(') j++;
      if (j > arg.to || match[j] < 0) return -1;
      const next = tokens[match[j] + 1];
      return next && next.value === '{' && match[j] + 1 <= arg.to ? match[j] + 1 : -1;
    }
    // Skip parameter lists and destructuring, whose braces are not the body.
    if (t.type === 'punc' && (t.value === '(' || t.value === '[' || t.value === '{') && match[i] > i) i = match[i];
  }
  return -1;
}

/**
 * Comments in a call's head, at the end of its line, and in the block above it.
 * Comments inside a body are about the code there, not about the skip.
 */
function commentText({ src, tokens, comments, starts, line }: Source, startTok: Token, endTok: Token, body: number): string[] {
  const texts: string[] = [];
  const headEnd = body >= 0 ? tokens[body].start : endTok.end;
  const endLine = line(endTok.end - 1);
  for (const c of comments) {
    if (c.start >= startTok.start && c.start < headEnd) texts.push(c.value);
    else if (body < 0 && c.start >= endTok.end && line(c.start) === endLine) texts.push(c.value);
  }
  let l = line(startTok.start) - 1;
  while (l >= 1) {
    const above = comments.filter((c) => line(c.end) === l || (line(c.start) <= l && line(c.end) >= l));
    if (!above.length) break;
    const lineText = src.slice(starts[l - 1], starts[l] === undefined ? src.length : starts[l] - 1).trim();
    if (!/^(\/\/|\/\*|\*)/.test(lineText)) break;
    texts.unshift(...above.map((c) => c.value));
    l = Math.min(...above.map((c) => line(c.start))) - 1;
  }
  return [...new Set(texts)];
}

/** The innermost enclosing describe's lines, or the whole file. */
function scopeOf({ tokens, starts, line }: Source, up: Enclosing[]): { from: number; to: number } {
  const d = up.find((u) => u.call.info.context === 'describe');
  if (!d) return { from: 1, to: starts.length };
  return { from: line(tokens[d.call.start].start), to: line(tokens[d.call.chainedClose || d.call.close].end) };
}

/** How a marker call is written: with its own title, or as a modifier with a reason and condition. */
interface MarkerForm {
  titleForm: boolean;
  reason?: string;
  condition: ReturnType<typeof conditionOf>;
  ownTitle?: string;
  ownDetails?: Span;
}

function markerForm({ tokens }: Source, call: Call): MarkerForm {
  const { info } = call;
  if (info.chained) {
    // A plain runIf has no marker and never gets here; an explicit .skip in the chain always skips.
    const chained = call.chainedArgs || [];
    return {
      titleForm: true,
      condition: info.skipIf ? conditionOf(tokens, call.args[0]) : 'none',
      ownTitle: stringValue(tokens, chained[0]),
      ownDetails: chained.length >= 3 ? chained[1] : undefined,
    };
  }
  const first = stringValue(tokens, call.args[0]);
  const last = call.args[call.args.length - 1];
  const hasFn = call.args.length >= 2 && last && isFunctionArg(tokens, last);
  const titleForm = call.name !== 'this.skip' && first !== undefined
    && (hasFn || info.xPrefixed || info.context === 'describe' || !info.playwrightStyle);
  if (titleForm) return { titleForm, condition: 'none', ownTitle: first, ownDetails: call.args.length >= 3 ? call.args[1] : undefined };
  if (call.args.length === 1 && first !== undefined) return { titleForm, condition: 'none', reason: first };
  return { titleForm, condition: conditionOf(tokens, call.args[0]), reason: stringValue(tokens, call.args[1]) };
}

/**
 * Playwright records a modifier at load time only at file or describe level, outside
 * tests and hooks, with a condition that is not a function of fixtures.
 */
function isLoadTime(call: Call, form: MarkerForm, up: Enclosing[], topFnDepth: number, hookOrBody: boolean): boolean {
  if (form.titleForm) return true;
  const directly = up.length ? up[0].call.info.context === 'describe' && up[0].fnDepth <= 1 : topFnDepth === 0;
  return directly && !hookOrBody && form.condition !== 'function' && call.name !== 'this.skip';
}

/** The references a marker names: in its reason, titles, tags, annotations and nearby comments. */
function refsOf(
  s: Source,
  call: Call,
  form: MarkerForm,
  contexts: CallContext[],
  config: { keys: Config['keys']; annotationTypes: string[] },
): { rawRefs: RawRef[]; commentRefs: RawRef[] } {
  const { tokens, match } = s;
  const refTexts: RefText[] = [];
  if (form.reason) refTexts.push({ text: form.reason });
  for (const c of contexts) {
    refTexts.push(...titleTagText(c.title));
    refTexts.push(...detailsRefsText(tokens, c.details, match, config.annotationTypes));
  }
  refTexts.push(...titleTagText(form.ownTitle));
  refTexts.push(...detailsRefsText(tokens, form.ownDetails, match, config.annotationTypes));
  const ownArgs = call.chainedArgs || call.args;
  const body = form.titleForm ? bodyOpen(s, ownArgs[ownArgs.length - 1]) : -1;
  for (const text of commentText(s, tokens[call.start], tokens[call.chainedClose || call.close], body)) refTexts.push({ text, comment: true });

  const rawRefs: RawRef[] = [];
  const commentRefs: RawRef[] = [];
  for (const { text, hint, comment } of refTexts) {
    for (const ref of extractRefs(text, config.keys, { comment })) {
      const r = withHint(ref, hint);
      if (comment) addRef(commentRefs, r);
      addRef(rawRefs, r);
    }
  }
  return { rawRefs, commentRefs };
}

/**
 * Scan one file's source. loadTime: Playwright records the marker while loading the
 * file, so --list sees it; scope: the lines a modifier outside any test applies to.
 */
export function scanSource(src: string, file: string, config: Pick<Config, 'keys'> & { annotationTypes?: string[] }): ScanEntry[] {
  const s = readSource(src, file);
  const refConfig = { keys: config.keys, annotationTypes: config.annotationTypes || DEFAULTS.annotationTypes };
  const calls = findCalls(s);
  const entries: ScanEntry[] = [];
  for (const call of calls.byOpen.values()) {
    const { info } = call;
    if (!info.marker) continue;
    const form = markerForm(s, call);
    if (form.condition === 'never') continue;
    const { up, topFnDepth, insideIf } = enclosing(s, calls, call.start);
    const contexts = up.map((u) => contextOf(s, u.call)).filter((c): c is CallContext => Boolean(c));
    const describes = contexts.filter((c) => c.kind === 'describe').reverse().map((d) => d.title);
    const innerTest = contexts.find((c) => c.kind === 'test');
    const hookOrBody = up.some((u) => u.call.info.hook) || Boolean(innerTest);

    let title: string;
    if (form.titleForm) title = [...describes, form.ownTitle === undefined ? '(dynamic title)' : form.ownTitle].join(' › ');
    else if (innerTest) title = [...describes, innerTest.title].join(' › ');
    else if (describes.length) title = `${describes.join(' › ')} (every test)`;
    else title = '(every test in the file)';

    const { rawRefs, commentRefs } = refsOf(s, call, form, contexts, refConfig);
    // Jest, Mocha and Cypress have no skip reason, so keys go in titles; read only as a
    // last resort, because a title can also name the ticket the test covers.
    if (!rawRefs.length) {
      const titles = [...describes, form.titleForm ? form.ownTitle : innerTest && innerTest.title].filter((t): t is string => Boolean(t));
      for (const text of titles) {
        for (const ref of extractRefs(text, config.keys)) addRef(rawRefs, ref);
      }
    }

    const startTok = s.tokens[call.start];
    const callLine = s.line(startTok.start);
    const conditional = form.condition === 'expression' || form.condition === 'function';
    entries.push({
      file,
      line: callLine,
      column: startTok.start - s.starts[callLine - 1] + 1,
      title,
      kind: info.marker,
      reason: form.reason || undefined,
      conditional: conditional || insideIf || undefined,
      condition: conditional ? sourceText(src, s.tokens, call.args[0]).slice(0, 120) : undefined,
      loadTime: isLoadTime(call, form, up, topFnDepth, hookOrBody),
      testLine: innerTest ? innerTest.line : undefined,
      scope: !form.titleForm && !innerTest ? scopeOf(s, up) : undefined,
      rawRefs,
      commentRefs,
      origin: 'scan',
    });
  }
  entries.sort((a, b) => a.line - b.line || a.column - b.column);
  return entries;
}

const TEST_FILE = /(^|[/.])(spec|test|tests|cy)\.[cm]?[jt]sx?$|(^|\/)__tests__\/.*\.[cm]?[jt]sx?$/;
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', 'out', 'playwright-report', 'test-results', 'blob-report', '.cache']);

function walk(dir: string, visit: (file: string) => void): void {
  let list: fs.Dirent[];
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of list) {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) {
      if (!SKIP_DIRS.has(d.name)) walk(full, visit);
    } else if (d.isFile()) visit(full);
  }
}

/** Test files under folders (by name), any JS or TS file matching a glob, and plain files as given. */
export function findFiles(patterns: string[], cwd: string): string[] {
  const found = new Set<string>();
  const rel = (f: string): string => displayPath(cwd, f);
  for (const p of patterns.length ? patterns : ['.']) {
    if (hasGlobChars(p)) {
      // The pattern goes through the same path form as the files it is matched against.
      const re = globToRegExp(rel(path.resolve(cwd, p)));
      const base = p.split('/').filter((_, i, all) => !all.slice(0, i + 1).some(hasGlobChars)).join('/') || '.';
      walk(path.resolve(cwd, base), (f) => {
        if (SOURCE_FILE.test(f) && re.test(rel(f))) found.add(f);
      });
      continue;
    }
    const full = path.resolve(cwd, p);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      throw new Error(`no such file or folder: ${p}`);
    }
    if (stat.isFile()) found.add(full);
    else walk(full, (f) => {
      if (TEST_FILE.test(rel(f)) || TEST_FILE.test(path.basename(f))) found.add(f);
    });
  }
  return [...found].sort();
}

/** Scan files on disk. Returns entries with file paths as displayPath gives them. */
export function scanFiles(files: string[], config: Parameters<typeof scanSource>[2], cwd: string = process.cwd()): ScanEntry[] {
  const out: ScanEntry[] = [];
  for (const f of files) {
    let src: string;
    try {
      src = fs.readFileSync(f, 'utf8');
    } catch (err: unknown) {
      if (errorCode(err) === 'ENOENT') continue;
      throw err;
    }
    out.push(...scanSource(src, displayPath(cwd, f), config));
  }
  return out;
}
