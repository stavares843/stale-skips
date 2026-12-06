'use strict';

const path = require('node:path');
const { extractRefs, refsFromTag, refId } = require('./keys');

const MARKERS = ['skip', 'fixme', 'fail'];

/** The provider an annotation type points bare keys at, if any. */
function hintFor(type) {
  return type === 'jira' || type === 'linear' ? type : undefined;
}

function relative(rootDir, file) {
  if (!file) return '';
  const rel = rootDir ? path.relative(rootDir, file) : file;
  return (rel && !rel.startsWith('..') ? rel : file).split(path.sep).join('/');
}

/**
 * References from a test's marker reasons, issue annotations and tags.
 * Returns ref objects, each with an optional provider hint.
 */
function refsForTest({ markers, annotations, tags }, config) {
  const refs = [];
  for (const m of markers) refs.push(...extractRefs(m.description, config.keys));
  for (const a of annotations) {
    if (!a || !config.annotationTypes.includes(a.type) || !a.description) continue;
    const hint = hintFor(a.type);
    for (const ref of extractRefs(a.description, config.keys)) refs.push(hint && !ref.provider ? { ...ref, hint } : ref);
  }
  for (const tag of tags || []) refs.push(...refsFromTag(tag, config.keys));
  const seen = new Set();
  return refs.filter((r) => {
    const id = refId(r);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** Where a Playwright test is and what it is called, as reports show it. */
function describeTest(test, rootDir) {
  const titlePath = typeof test.titlePath === 'function' ? test.titlePath() : ['', '', '', test.title];
  return {
    titlePath,
    project: titlePath[1] || undefined,
    title: titlePath.slice(3).join(' › ') || test.title,
    file: relative(rootDir, test.location && test.location.file),
    line: test.location ? test.location.line : undefined,
    column: test.location ? test.location.column : undefined,
  };
}

/**
 * Every test of a Playwright suite that carries a skip, fixme or fail marker,
 * whether static (seen at load time, also with --list) or from the run.
 * A test that appears in several projects is one entry listing them all.
 *
 * A test reported as skipped with no marker (a serial group after a failure,
 * a test cut by --max-failures) is not a skip anyone wrote, and is left out.
 *
 * commentRefs(file, markerLine) returns the references written in comments
 * next to the marker call, read from the source. They count like a skip
 * reason, so a key in the title is used only when neither names an issue.
 */
function collectFromSuite(suite, config, { rootDir, origin, commentRefs }) {
  const byKey = new Map();
  for (const test of suite.allTests()) {
    const results = test.results || [];
    const seen = new Set();
    const annotations = [];
    for (const a of [...(test.annotations || []), ...results.flatMap((r) => r.annotations || [])]) {
      if (!a) continue;
      const loc = a.location ? `${a.location.line}:${a.location.column}` : '';
      const k = `${a.type}\u0000${a.description || ''}\u0000${loc}`;
      if (seen.has(k)) continue;
      seen.add(k);
      annotations.push(a);
    }
    const markers = annotations.filter((a) => MARKERS.includes(a.type));
    if (!markers.length) continue;

    const { titlePath, project, title, file, line } = describeTest(test, rootDir);
    const key = `${file}:${line}:${title}`;

    const reasons = [...new Set(markers.map((m) => m.description).filter(Boolean))];
    const entry = byKey.get(key) || {
      file,
      line,
      column: test.location ? test.location.column : undefined,
      title,
      kind: markers[0].type,
      reason: reasons.join('; ') || undefined,
      markerLine: markers[0].location ? markers[0].location.line : undefined,
      projects: [],
      rawRefs: [],
      origin,
    };
    if (project && !entry.projects.includes(project)) entry.projects.push(project);
    const known = new Set(entry.rawRefs.map(refId));
    let found = refsForTest({ markers, annotations, tags: test.tags }, config);
    if (commentRefs) {
      for (const m of markers) {
        if (!m.location) continue;
        for (const r of commentRefs(file, m.location.line) || []) {
          if (!found.some((f) => refId(f) === refId(r))) found.push(r);
        }
      }
    }
    // Titles are read only when nothing else names an issue, because a title
    // can also name the ticket the test covers rather than the one blocking it.
    if (!found.length) found = titlePath.slice(3).flatMap((t) => extractRefs(t, config.keys));
    for (const r of found) {
      if (!known.has(refId(r))) entry.rawRefs.push(r);
    }
    byKey.set(key, entry);
  }
  return [...byKey.values()];
}

module.exports = { collectFromSuite, refsForTest, relative, describeTest, MARKERS };
