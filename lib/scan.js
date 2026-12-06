'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { extractRefs, refId } = require('./keys');

/*
 * A static scanner for skipped tests. It reads JavaScript and TypeScript
 * test files without running them, so it covers Playwright, Jest, Vitest,
 * Mocha and Cypress alike.
 *
 * It is not a parser. A small tokenizer understands strings, template
 * literals, comments and regular expressions well enough to find calls and
 * their arguments; everything else is matched on tokens.
 */

// ---------------------------------------------------------------- tokenizer

const KEYWORDS_BEFORE_EXPRESSION = new Set([
  'return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await',
]);

function lineStarts(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') starts.push(i + 1);
  return starts;
}

function lineAt(starts, pos) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };

/**
 * Split source into tokens: { type, value, start, end } with type one of
 * id, num, str, tpl, regex, punc, jsx. Comments go to a separate list.
 * A template literal's value is its raw text; `dynamic` is set when it has
 * a ${} part.
 *
 * With jsx (the default; off for .ts, .mts and .cts files, where "<T>x" is a
 * type assertion), a "<" where an expression starts begins a JSX element,
 * which becomes one jsx token. Its text is not code: an apostrophe, a lone
 * backtick or the "/" of "</div>" in it starts nothing. A "<" that does not
 * read as a well-formed tag, or an element that never closes, is an
 * ordinary punctuation mark.
 */
function tokenize(src, { jsx = true } = {}) {
  const tokens = [];
  const comments = [];
  let i = 0;
  const n = src.length;

  const prevSignificant = () => tokens[tokens.length - 1];

  function regexAllowed() {
    const p = prevSignificant();
    if (!p) return true;
    if (p.type === 'punc') return p.value !== ')' && p.value !== ']';
    if (p.type === 'id') return KEYWORDS_BEFORE_EXPRESSION.has(p.value);
    return false;
  }

  // Skip a ${ ... } part of a template, starting after "${". Returns the
  // position after the closing brace.
  function skipTemplateExpression(pos) {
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

  function readString(start) {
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
      // A quote cannot span lines: this was not a string (an apostrophe
      // in JSX text, say). Report it as a lone punctuation mark.
      if (c === '\n') return { ok: false, end: start + 1 };
      value += c;
      pos++;
    }
    return { ok: false, end: start + 1 };
  }

  function readTemplate(start) {
    let pos = start + 1;
    let dynamic = false;
    while (pos < n) {
      const c = src[pos];
      if (c === '\\') {
        pos += 2;
        continue;
      }
      if (c === '`') return { value: src.slice(start + 1, pos), end: pos + 1, dynamic };
      if (c === '$' && src[pos + 1] === '{') {
        dynamic = true;
        pos = skipTemplateExpression(pos + 2);
        continue;
      }
      pos++;
    }
    return { value: src.slice(start + 1), end: n, dynamic };
  }

  // A JSX tag starting at pos: { end, kind: 'open' | 'close' | 'self' }, or
  // undefined when it is not one.
  function readTag(pos) {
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
  function readJsx(start) {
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
      tokens.push({ type: 'tpl', value: t.value, dynamic: t.dynamic, start: i, end: t.end });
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
function matchBrackets(tokens) {
  const match = new Array(tokens.length).fill(-1);
  const parent = new Array(tokens.length).fill(-1);
  const stack = [];
  const pairs = { ')': '(', ']': '[', '}': '{' };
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

// ----------------------------------------------------------- call analysis

const ROOTS = new Set(['test', 'it', 'describe', 'context', 'specify', 'suite', 'xit', 'xtest', 'xdescribe', 'xcontext', 'xspecify']);
const MODIFIERS = new Set(['describe', 'only', 'skip', 'fixme', 'fail', 'failing', 'serial', 'parallel', 'concurrent', 'sequential', 'skipIf', 'runIf', 'each', 'todo']);
const DESCRIBE_WORDS = new Set(['describe', 'context', 'suite', 'xdescribe', 'xcontext']);
const HOOKS = new Set(['beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'before', 'after', 'step']);

/** The dotted callee name ending at token index end (inclusive), and where it starts. */
function calleeBefore(tokens, end) {
  const parts = [];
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
function splitArgs(tokens, open, close, match) {
  const args = [];
  let cur = [];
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

function argTokens(tokens, arg) {
  return tokens.slice(arg.from, arg.to + 1);
}

function stringValue(tokens, arg) {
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

function isFunctionArg(tokens, arg) {
  const ts = argTokens(tokens, arg);
  if (ts.some((t) => t.type === 'id' && t.value === 'function')) return true;
  return ts.some((t) => t.type === 'punc' && t.value === '=>');
}

function sourceText(src, tokens, arg) {
  return src.slice(tokens[arg.from].start, tokens[arg.to].end).replace(/\s+/g, ' ').trim();
}

/**
 * Annotation descriptions and tags written in an options object, such as
 * { tag: '@PROJ-1', annotation: { type: 'issue', description: 'PROJ-2' } }.
 * Returns [{ text, hint }].
 */
function detailsRefsText(tokens, arg, match, annotationTypes) {
  if (!arg) return [];
  const out = [];
  for (let i = arg.from; i <= arg.to; i++) {
    const t = tokens[i];
    if (!(t.type === 'punc' && t.value === '{' && match[i] > i)) continue;
    const close = match[i];
    const props = {};
    for (let j = i + 1; j < close; j++) {
      const k = tokens[j];
      if ((k.type === 'id' || k.type === 'str') && tokens[j + 1] && tokens[j + 1].value === ':') {
        const v = tokens[j + 2];
        if (v && (v.type === 'str' || v.type === 'tpl')) props[k.value] = v.value;
        if (k.value === 'tag' && v) {
          if (v.type === 'str' || v.type === 'tpl') out.push({ text: v.value.replace(/^@/, '') });
          else if (v.value === '[' && match[j + 2] > j + 2) {
            for (let m = j + 3; m < match[j + 2]; m++) {
              if (tokens[m].type === 'str' || tokens[m].type === 'tpl') out.push({ text: tokens[m].value.replace(/^@/, '') });
            }
          }
        }
      }
      if (tokens[j].value === '{' && match[j] > j) j = match[j];
    }
    if (props.type && annotationTypes.includes(props.type) && props.description) {
      out.push({ text: props.description, hint: props.type === 'jira' || props.type === 'linear' ? props.type : undefined });
    }
  }
  return out;
}

/** "@PROJ-1" style tags written inside a title. */
function titleTagText(title) {
  if (!title) return [];
  return (String(title).match(/@\S+/g) || []).map((t) => ({ text: t.slice(1) }));
}

/** Classify a call by its callee. Returns undefined for calls of no interest. */
function classifyCallee(parts) {
  const root = parts[0];
  if (root === 'this' && parts.length === 2 && parts[1] === 'skip') return { marker: 'skip', form: 'modifier', framework: 'mocha' };
  if (!ROOTS.has(root)) return undefined;
  const rest = parts.slice(1);
  if (!rest.every((p) => MODIFIERS.has(p))) {
    if (rest.length === 1 && HOOKS.has(rest[0])) return { hook: true };
    return undefined;
  }
  const isDescribe = DESCRIBE_WORDS.has(root) || rest.includes('describe');
  if (rest.includes('todo')) return { context: isDescribe ? 'describe' : 'test' };
  let marker;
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

function conditionOf(tokens, arg) {
  if (!arg) return 'none';
  if (arg.from === arg.to) {
    const t = tokens[arg.from];
    if (t.type === 'id' && t.value === 'true') return 'none';
    if (t.type === 'id' && t.value === 'false') return 'never';
  }
  return isFunctionArg(tokens, arg) ? 'function' : 'expression';
}

/**
 * Scan one file's source. Returns entries:
 *   { file, line, column, title, kind, reason, rawRefs, commentRefs, conditional, loadTime, testLine, origin: 'scan' }
 * commentRefs are the references that came from comments, a subset of rawRefs.
 * scope is { from, to }, the lines a modifier outside any test applies to.
 * loadTime is true when Playwright would record the marker while loading the
 * file (and so would see it with --list): title forms, and modifiers called
 * directly at file or describe level with no function condition.
 */
function scanSource(src, file, config) {
  const keys = config.keys;
  const annotationTypes = config.annotationTypes || ['issue', 'jira', 'blocked-by', 'linear', 'github'];
  const { tokens, comments } = tokenize(src, { jsx: !/\.[cm]?ts$/.test(String(file)) });
  const { match, parent } = matchBrackets(tokens);
  const starts = lineStarts(src);
  const line = (pos) => lineAt(starts, pos);

  // Every call of interest, keyed by the index of its "(".
  const calls = new Map();
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (!(t.type === 'punc' && t.value === '(' && match[i] > i)) continue;
    const callee = calleeBefore(tokens, i - 1);
    if (!callee) continue;
    const info = classifyCallee(callee.parts);
    if (!info) continue;
    const args = splitArgs(tokens, i, match[i], match);
    const call = { open: i, close: match[i], start: callee.start, name: callee.parts.join('.'), info, args };
    if (info.chained && tokens[match[i] + 1] && tokens[match[i] + 1].value === '(' && match[match[i] + 1] > 0) {
      const o = match[i] + 1;
      call.chainedArgs = splitArgs(tokens, o, match[o], match);
      call.chainedOpen = o;
      call.chainedClose = match[o];
    }
    calls.set(i, call);
  }

  // The title and options of test-like calls, used as context.
  const contextOf = (call) => {
    const args = call.chainedArgs || call.args;
    const title = stringValue(tokens, args[0]);
    if (title === undefined) return undefined;
    const details = args.length >= 3 ? args[1] : undefined;
    return { title, details, kind: call.info.context, line: line(tokens[call.start].start) };
  };

  const chainedOwner = new Map();
  for (const c of calls.values()) if (c.chainedOpen !== undefined) chainedOwner.set(c.chainedOpen, c);

  // Walk up from a token through its enclosing brackets. Returns the calls
  // of interest whose argument list contains it, innermost first, each with
  // the number of function bodies between it and the token below it, and
  // whether an if/else or loop wraps the token.
  function enclosing(index) {
    const out = [];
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
        const owner = calls.get(p) || chainedOwner.get(p);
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

  // The block a function argument opens, as a token index, or -1 when the
  // argument is not a function with a block body.
  function bodyOpen(arg) {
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

  // Comments that annotate a call: the ones in its head (from the callee to
  // the "{" that opens its callback, or to its closing parenthesis when it
  // has no callback), one at the end of a call that has no callback, and the
  // comment block directly above it. Comments inside a test or describe
  // body are about the code there, not about the skip.
  const commentText = (startTok, endTok, body) => {
    const texts = [];
    const headEnd = body >= 0 ? tokens[body].start : endTok.end;
    const endLine = line(endTok.end - 1);
    for (const c of comments) {
      if (c.start >= startTok.start && c.start < headEnd) texts.push(c.value);
      else if (body < 0 && c.start >= endTok.end && line(c.start) === endLine) texts.push(c.value);
    }
    const startLine = line(startTok.start);
    let l = startLine - 1;
    while (l >= 1) {
      const above = comments.filter((c) => line(c.end) === l || (line(c.start) <= l && line(c.end) >= l));
      if (!above.length) break;
      const lineText = src.slice(starts[l - 1], starts[l] === undefined ? src.length : starts[l] - 1).trim();
      if (!/^(\/\/|\/\*|\*)/.test(lineText)) break;
      texts.unshift(...above.map((c) => c.value));
      l = Math.min(...above.map((c) => line(c.start))) - 1;
    }
    return [...new Set(texts)];
  };

  // The lines a describe-level or file-level modifier applies to: those of
  // the innermost enclosing describe call, or the whole file.
  const scopeOf = (up) => {
    const d = up.find((u) => u.call.info.context === 'describe');
    if (!d) return { from: 1, to: starts.length };
    return { from: line(tokens[d.call.start].start), to: line(tokens[d.call.chainedClose || d.call.close].end) };
  };

  const entries = [];
  for (const call of calls.values()) {
    const { info } = call;
    if (!info.marker) continue;
    const startTok = tokens[call.start];
    const { up, topFnDepth, insideIf } = enclosing(call.start);
    const contexts = up.map((u) => contextOf(u.call)).filter(Boolean);
    const describes = contexts.filter((c) => c.kind === 'describe').reverse();
    const innerTest = contexts.find((c) => c.kind === 'test');
    const hookOrBody = up.some((u) => u.call.info.hook) || Boolean(innerTest);

    let titleForm;
    let reason;
    let condition = 'none';
    let ownTitle;
    let ownDetails;
    if (info.chained) {
      titleForm = true;
      if (info.skipIf) condition = conditionOf(tokens, call.args[0]);
      if (info.runIf) continue; // runIf skips when false; it reads as a run condition, not a skip
      const chained = call.chainedArgs || [];
      ownTitle = stringValue(tokens, chained[0]);
      ownDetails = chained.length >= 3 ? chained[1] : undefined;
    } else {
      const first = stringValue(tokens, call.args[0]);
      const last = call.args[call.args.length - 1];
      const hasFn = call.args.length >= 2 && last && isFunctionArg(tokens, last);
      titleForm = first !== undefined && (hasFn || info.xPrefixed || info.context === 'describe' || !info.playwrightStyle);
      if (call.name === 'this.skip') titleForm = false;
      if (titleForm) {
        ownTitle = first;
        ownDetails = call.args.length >= 3 ? call.args[1] : undefined;
      } else if (call.args.length === 1 && first !== undefined) {
        reason = first;
      } else {
        condition = conditionOf(tokens, call.args[0]);
        reason = stringValue(tokens, call.args[1]);
      }
    }
    if (condition === 'never') continue;

    // Playwright records a modifier while loading the file when it is called
    // at file level or directly in a describe callback, not in a test body
    // or a hook, and its condition is not a function of fixtures.
    let directly;
    if (!up.length) directly = topFnDepth === 0;
    else directly = up[0].call.info.context === 'describe' && !up[0].call.info.marker ? up[0].fnDepth <= 1 : false;
    if (up.length && up[0].call.info.context === 'describe' && up[0].call.info.marker) directly = up[0].fnDepth <= 1;
    const conditional = condition === 'expression' || condition === 'function' || insideIf;
    const loadTime = titleForm ? true : directly && !hookOrBody && condition !== 'function' && call.name !== 'this.skip';

    const titleParts = describes.map((d) => d.title);
    let title;
    if (titleForm) title = [...titleParts, ownTitle === undefined ? '(dynamic title)' : ownTitle].join(' › ');
    else if (innerTest) title = [...titleParts, innerTest.title].join(' › ');
    else if (titleParts.length) title = `${titleParts.join(' › ')} (every test)`;
    else title = '(every test in the file)';

    const refTexts = [];
    if (reason) refTexts.push({ text: reason });
    for (const c of contexts) {
      refTexts.push(...titleTagText(c.title));
      refTexts.push(...detailsRefsText(tokens, c.details, match, annotationTypes));
    }
    refTexts.push(...titleTagText(ownTitle));
    refTexts.push(...detailsRefsText(tokens, ownDetails, match, annotationTypes));
    const endTok = tokens[call.chainedClose || call.close];
    const ownArgs = call.chainedArgs || call.args;
    const body = titleForm ? bodyOpen(ownArgs[ownArgs.length - 1]) : -1;
    for (const text of commentText(startTok, endTok, body)) refTexts.push({ text, comment: true });

    const rawRefs = [];
    const commentRefs = [];
    const seen = new Set();
    for (const { text, hint, comment } of refTexts) {
      for (const ref of extractRefs(text, keys, { comment })) {
        const r = hint && !ref.provider ? { ...ref, hint } : ref;
        const id = refId(r);
        if (comment && !commentRefs.some((x) => refId(x) === id)) commentRefs.push(r);
        if (!seen.has(id)) {
          seen.add(id);
          rawRefs.push(r);
        }
      }
    }

    // Jest, Mocha and Cypress have no skip reason: the title is where a key
    // gets written. Titles are read only when nothing else names an issue,
    // because a title can also name the ticket the test covers.
    if (!rawRefs.length) {
      const titles = [...titleParts, titleForm ? ownTitle : innerTest && innerTest.title].filter(Boolean);
      for (const text of titles) {
        for (const ref of extractRefs(text, keys)) {
          const id = refId(ref);
          if (!seen.has(id)) {
            seen.add(id);
            rawRefs.push(ref);
          }
        }
      }
    }

    const callLine = line(startTok.start);
    entries.push({
      file,
      line: callLine,
      column: startTok.start - starts[callLine - 1] + 1,
      title,
      kind: info.marker,
      reason: reason || undefined,
      conditional: conditional || undefined,
      condition: condition === 'expression' || condition === 'function' ? sourceText(src, tokens, call.args[0]).slice(0, 120) : undefined,
      loadTime,
      testLine: innerTest ? innerTest.line : undefined,
      scope: !titleForm && !innerTest ? scopeOf(up) : undefined,
      rawRefs,
      commentRefs,
      origin: 'scan',
    });
  }
  entries.sort((a, b) => a.line - b.line || a.column - b.column);
  return entries;
}

// ------------------------------------------------------------------- files

const TEST_FILE = /(^|[/.])(spec|test|tests|cy)\.[cm]?[jt]sx?$|(^|\/)__tests__\/.*\.[cm]?[jt]sx?$/;
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', 'out', 'playwright-report', 'test-results', 'blob-report', '.cache']);

function walk(dir, visit) {
  let list;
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

/**
 * The test files named by paths and globs, relative to cwd. A directory is
 * searched for *.spec.*, *.test.*, *.cy.* and __tests__ files. A glob matches
 * any JavaScript or TypeScript file. A plain file is always scanned.
 */
function findFiles(patterns, cwd) {
  const { globToRegExp, hasGlobChars } = require('./glob');
  const found = new Set();
  const rel = (f) => path.relative(cwd, f).split(path.sep).join('/');
  for (const p of patterns.length ? patterns : ['.']) {
    if (hasGlobChars(p)) {
      const re = globToRegExp(p.replace(/^\.\//, ''));
      const base = p.split('/').filter((seg, i, all) => !all.slice(0, i + 1).some(hasGlobChars)).join('/') || '.';
      walk(path.resolve(cwd, base), (f) => {
        if (SOURCE_FILE.test(f) && re.test(rel(f))) found.add(f);
      });
      continue;
    }
    const full = path.resolve(cwd, p);
    let stat;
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

/** Scan files on disk. Returns entries with file paths relative to cwd. */
function scanFiles(files, config, cwd = process.cwd()) {
  const out = [];
  for (const f of files) {
    let src;
    try {
      src = fs.readFileSync(f, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    const rel = path.relative(cwd, f).split(path.sep).join('/');
    out.push(...scanSource(src, rel, config));
  }
  return out;
}

module.exports = { scanSource, scanFiles, findFiles, tokenize, TEST_FILE };
